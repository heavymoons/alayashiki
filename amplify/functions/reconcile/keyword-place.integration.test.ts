import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { KEYWORD_RECOUNT_PLACE, WORKSPACE_ID } from '../../shared/constants'
import { keywordPk, linkedSk, workspacePageId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Where the keyword recount carries on from, against a real DynamoDB (#159).
 *
 * The finding this pins: with no place kept between runs, a vocabulary larger
 * than one run's share has every run start from the first keyword, and the
 * keywords late in key order are never looked at again. So the share here is
 * made as small as it goes — a deadline already past, which the pass answers
 * by finishing exactly one keyword and stopping — and what is checked is that
 * runs carry on rather than start over, that the last keywords are reached and
 * corrected, that the run which reaches the end lets the next start from the
 * top, and that keeping the place never touches anything else on the
 * `Workspace` row.
 */
const suffix = `kwp${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

type Recount = (
  now: string,
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; observed: number; corrected: number; rowsFailed: number; drained: boolean }>
let recountKeywordStats: Recount

/** What the row holds besides the place: what the sweep must never write. */
const workspaceRow = {
  workspaceId: WORKSPACE_ID,
  workspaceRef: 'workspace-ref-keyword-place',
  adminCount: 2,
  treeVersion: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  label: 'Kept as it was',
  purpose: 'team',
  projectScope: ['alayashiki'],
  transferId: 'transfer-1',
  transferKind: 'export',
  transferPhase: 'pages',
  transferSince: '2026-01-01T00:00:00.000Z',
  __typename: 'Workspace',
}

/** Twelve keywords in key order; each linked from one page, the last two counted wrong. */
const keywords = Array.from({ length: 12 }, (_, i) => `kp-${String(i).padStart(2, '0')}`)
const drifted = keywords.slice(-2)

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(tableEnvironment(suffix))
  ;({ recountKeywordStats } = (await import('./handler')) as never)

  await db.send(new PutCommand({ TableName: tableName('Workspace', suffix), Item: workspaceRow }))
  for (const keyword of keywords) {
    const pageId = `page-${keyword}`
    await db.send(
      new PutCommand({
        TableName: tableName('PageKeyword', suffix),
        Item: {
          workspacePageId: workspacePageId(WORKSPACE_ID, pageId),
          keyword,
          workspaceId: WORKSPACE_ID,
          pageId,
          keywordPk: keywordPk(WORKSPACE_ID, keyword),
          linkedSk: linkedSk('2026-01-01T00:00:00.000Z', pageId),
          linkedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    )
    await db.send(
      new PutCommand({
        TableName: tableName('KeywordStat', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          keyword,
          count: drifted.includes(keyword) ? 4 : 1,
          version: 1,
          lastLinkedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    )
  }
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

const workspace = async () =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
        ConsistentRead: true,
      }),
    )
  ).Item!

const place = async () => (await workspace())[KEYWORD_RECOUNT_PLACE] as string | undefined

/** The row without the place, which must always be the row as it was seeded. */
const rest = async () => {
  const others = { ...(await workspace()) }
  delete others[KEYWORD_RECOUNT_PLACE]
  return others
}

const stat = async (keyword: string) =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('KeywordStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, keyword },
        ConsistentRead: true,
      }),
    )
  ).Item!

const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()
/** A share already spent: the pass finishes one keyword and stops. */
const spent = 0

describe.skipIf(!available)('where the keyword recount carries on from', () => {
  it('carries on across runs that cannot finish, reaches the last keywords, and starts over once it has', async () => {
    expect(await place()).toBeUndefined()

    // First time round: a look at each keyword, one per run, and nothing old
    // enough to correct yet.
    const firstNow = at(0)
    const firstCutoff = at(-600_000)
    for (const keyword of keywords) {
      const run = await recountKeywordStats(firstNow, firstCutoff, spent)
      expect(run).toMatchObject({ examined: 1, drained: false, rowsFailed: 0 })
      // The place is the keyword after the last run's, never the first again:
      // a run that started over would leave `kp-00` here every time.
      expect(await place()).toBe(keyword)
      expect(await rest()).toEqual(workspaceRow)
    }

    // The two late in key order were reached and written down, not corrected.
    for (const keyword of drifted) {
      expect(await stat(keyword)).toMatchObject({ count: 4, observedCount: 1, observedVersion: 1, version: 1 })
    }

    // The run after the last keyword finds nothing past it: it has reached the
    // end, says so, and takes the place away.
    const end = await recountKeywordStats(firstNow, firstCutoff, spent)
    expect(end).toMatchObject({ examined: 0, drained: true })
    expect(await place()).toBeUndefined()
    expect(await workspace()).toEqual(workspaceRow)

    // Second time round, past the grace window: it starts from the top again —
    // the place it leaves is the first keyword — and carries on to the end,
    // where the two drifted tallies are corrected.
    const secondNow = at(700_000)
    const secondCutoff = at(100_000)
    const places: (string | undefined)[] = []
    let corrected = 0
    for (let i = 0; i <= keywords.length; i += 1) {
      const run = await recountKeywordStats(secondNow, secondCutoff, spent)
      corrected += run.corrected
      places.push(await place())
      expect(await rest()).toEqual(workspaceRow)
      if (run.drained) break
    }
    expect(places).toEqual([...keywords, undefined])
    expect(corrected).toBe(drifted.length)
    for (const keyword of drifted) {
      const fixed = await stat(keyword)
      expect(fixed.count).toBe(1)
      expect(fixed.version).toBe(2)
      expect(fixed.observedCount).toBeUndefined()
    }

    // A run with time to spare walks everything from the top, and keeps no place.
    const whole = await recountKeywordStats(at(800_000), at(200_000), Date.now() + 60_000)
    expect(whole).toMatchObject({ examined: keywords.length, drained: true, corrected: 0 })
    expect(await place()).toBeUndefined()
    expect(await workspace()).toEqual(workspaceRow)
  })

  it('carries on after a place whose keyword has gone, and reaches one added before it next time round', async () => {
    // A run stopped at kp-05, and that keyword was deleted before the next.
    await db.send(
      new UpdateCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET #place = :place',
        ExpressionAttributeNames: { '#place': KEYWORD_RECOUNT_PLACE },
        ExpressionAttributeValues: { ':place': 'kp-05' },
      }),
    )
    await db.send(
      new DeleteCommand({ TableName: tableName('KeywordStat', suffix), Key: { workspaceId: WORKSPACE_ID, keyword: 'kp-05' } }),
    )
    // And a new keyword arrived before the place, with a tally that is wrong.
    await db.send(
      new PutCommand({
        TableName: tableName('KeywordStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, keyword: 'kp-01a', count: 3, version: 1 },
      }),
    )

    const next = await recountKeywordStats(at(0), at(-600_000), spent)
    expect(next).toMatchObject({ examined: 1, drained: false })
    expect(await place()).toBe('kp-06')

    // On to the end, without passing the new keyword: it is behind the place.
    const remaining = keywords.filter((keyword) => keyword > 'kp-06')
    for (const keyword of remaining) {
      await recountKeywordStats(at(0), at(-600_000), spent)
      expect(await place()).toBe(keyword)
    }
    expect(await recountKeywordStats(at(0), at(-600_000), spent)).toMatchObject({ examined: 0, drained: true })
    expect(await place()).toBeUndefined()
    expect((await stat('kp-01a')).observedCount).toBeUndefined()

    // The next time round starts from the top, so it is reached.
    await recountKeywordStats(at(0), at(-600_000), Date.now() + 60_000)
    expect(await stat('kp-01a')).toMatchObject({ count: 3, observedCount: 0 })
    expect(await workspace()).toEqual(workspaceRow)
  })
})
