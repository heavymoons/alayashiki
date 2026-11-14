/**
 * `survey_wiki` (#181): what a reorganisation would be proposed from, read in
 * a few bounded steps and said as observations — never as a verdict.
 *
 * Asked for when someone wants the wiki reorganised for a purpose, or when an
 * agent wonders whether to propose it (#170). Every indicator carries what it
 * read (`scope`), what its value comes from (`basis`), whether it read all of
 * that (`complete`) and whether it rests on something that can be off
 * (`approximate`). There is no score and no threshold here: what counts as
 * "needs tidying" is for the reader, and for whoever tunes it later. Nothing
 * is written.
 *
 * Every step has a fixed, small read and the whole survey one deadline, so a
 * large wiki costs what a small one does. A step that runs out of time, or
 * fails, is named in `notMeasured` and the rest still answer; and what is not
 * measured at all is named there too, so an absent indicator is never
 * mistaken for a zero.
 */
import { BatchGetCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import {
  FOLD_SUGGESTED_AFTER,
  LAST_REVIEW_NO_GUIDE,
  PAGE_STATUSES,
  PAGE_TYPES,
  SURVEY_COUNT_PAGES,
  SURVEY_COUNT_ROWS,
  SURVEY_DEADLINE_MS,
  SURVEY_ITEMS,
  SURVEY_KEYWORD_ROWS,
  SURVEY_PAST_BODY_CHECKS,
  SURVEY_PAST_BODY_COMMENT_ROWS,
  SURVEY_PAST_BODY_ROWS,
  SURVEY_RECENT_DOCUMENTS,
  SURVEY_REVIEW_PAGES,
  SURVEY_REVIEW_ROWS,
  SURVEY_WANTED_ROWS,
  WORKSPACE_ID,
} from '../../shared/constants'
import {
  activeCommentPk,
  documentName,
  indexPendingPk,
  normalizeName,
  pageSizePk,
  pageTypeStatusPk,
  vocabularyPk,
  wantedPk,
  workspacePageId,
} from '../../shared/keys'
import { SEED_SETS } from '../../shared/seeds'
import { OUT_OF_TIME, beforeDeadline } from './page-reads'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type Item = Record<string, unknown>

export type SurveyItem = { label: string; value?: number | null; detail?: string | null }

export type SurveyIndicator = {
  name: string
  /** Null for an indicator with no number to give — a page that is not there, a time not recorded. */
  value: number | null
  /** False when a bound stopped the read inside its scope: the value is then a floor. */
  complete: boolean
  /** True when the value rests on tallies or an index that can lag or drift. */
  approximate: boolean
  /** How many things were looked at, when the value counts some of them. */
  outOf?: number | null
  /** What was read, and how much of it. */
  scope: string
  /** Where the value comes from. */
  basis: string
  items: SurveyItem[]
  note?: string | null
  /** Where the next call picks up, when this indicator did not get to everything it would read (#210). */
  cursor?: string | null
}

/**
 * Picking `pagesPastBody` up where an earlier call left it (#210): the index
 * key it reads below, and how the next one is handed back: put in this
 * workspace's cursor envelope (`sealCursor`) by the caller, which knows the
 * workspace. The envelope names the workspace; it is not a signature.
 */
export type PastBodyBounds = { before?: string; seal?: (before: string) => string }

export type SurveyGap = { name: string; why: string }

export type WikiSurvey = { observedAt: string; indicators: SurveyIndicator[]; notMeasured: SurveyGap[] }

/** What is never measured here, and where to look instead. */
const NOT_MEASURED: SurveyGap[] = [
  {
    name: 'commentsPastBody',
    why:
      'beyond the pages pagesPastBody read, no index spans every page: read_page returns commentsSinceBody for each page you open',
  },
  { name: 'duplicateSubjects', why: 'telling two pages are about one subject needs their bodies read' },
  { name: 'staleContent', why: 'telling a page is out of date needs its body read against how things are now' },
]

const KNOWN_PREFIXES = ['repo:', 'url:', 'project:', 'topic:', '#']

/** The guide a review is recorded on, in every seed language. */
const GUIDE_TITLES = [...new Set(Object.values(SEED_SETS).map((set) => set[5]!.title))]

class OutOfTime extends Error {}

/** A batch read whose keys DynamoDB left unprocessed and did not finish before the deadline. */
class NotWhole extends Error {}

/**
 * The deadline, or a test's own: a suite sharing one DynamoDB Local with every
 * other file is slower than a deployment, and a deadline tuned for the second
 * would make the first measure the machine rather than the survey. Never set
 * in a deployment.
 */
const deadlineMs = (): number => {
  const override = process.env.SURVEY_DEADLINE_MS_OVERRIDE
  if (override === undefined) return SURVEY_DEADLINE_MS
  const ms = Number(override)
  return Number.isFinite(ms) && ms > 0 ? ms : SURVEY_DEADLINE_MS
}

export const surveyWiki = async (
  client: DynamoDBDocumentClient,
  bounds: { deadlineMs?: number; only?: readonly string[]; pastBody?: PastBodyBounds } = {},
): Promise<WikiSurvey> => {
  const observedAt = new Date().toISOString()
  // A test's own deadline wins when it set one; otherwise the caller's, then the survey's.
  const overridden = process.env.SURVEY_DEADLINE_MS_OVERRIDE !== undefined
  const deadline = Date.now() + (overridden ? deadlineMs() : (bounds.deadlineMs ?? deadlineMs()))
  const indicators: SurveyIndicator[] = []
  const notMeasured: SurveyGap[] = []

  /** One request under the survey's deadline; out of time is thrown so the step stops whole. */
  const send = async <T>(command: (abortSignal: AbortSignal) => Promise<T>): Promise<T> => {
    const result = await beforeDeadline(deadline, command)
    if (result === OUT_OF_TIME) throw new OutOfTime()
    return result
  }
  /**
   * A `BatchGetItem` read whole, or not at all (#182 review).
   *
   * DynamoDB may leave some or all keys unprocessed and answer as though it
   * succeeded. A key missing from the answer is then not a row that is not
   * there, and taking it for one would say a page does not exist, or miss a
   * comment, as if that were certain. So what is left is asked again, with a
   * short pause, while the deadline allows; and if it is still not all there,
   * the step is not measured rather than answered from part of it.
   */
  const batchGet = async (
    tableName: string,
    keys: Item[],
    options: { ConsistentRead?: boolean; ProjectionExpression?: string } = {},
  ): Promise<Item[]> => {
    const rows: Item[] = []
    let left = keys
    for (let attempt = 0; left.length > 0; attempt += 1) {
      if (attempt > 0) {
        const pause = Math.min(50 * 2 ** (attempt - 1), 400)
        if (Date.now() + pause >= deadline) throw new NotWhole()
        await new Promise((done) => setTimeout(done, pause))
      }
      const result = await beforeDeadline(deadline, (abortSignal) =>
        client.send(new BatchGetCommand({ RequestItems: { [tableName]: { Keys: left, ...options } } }), { abortSignal }),
      )
      if (result === OUT_OF_TIME) throw attempt > 0 ? new NotWhole() : new OutOfTime()
      rows.push(...(result.Responses?.[tableName] ?? []))
      left = (result.UnprocessedKeys?.[tableName]?.Keys ?? []) as Item[]
    }
    return rows
  }

  const step = async (name: string, measure: () => Promise<SurveyIndicator[]>) => {
    // A caller that asked for some steps gets those and is not charged for the rest.
    if (bounds.only && !bounds.only.includes(name)) return
    try {
      indicators.push(...(await measure()))
    } catch (error) {
      if (error instanceof OutOfTime) {
        notMeasured.push({ name, why: 'out of time: the survey reached its deadline before this' })
        return
      }
      if (error instanceof NotWhole) {
        console.error(JSON.stringify({ event: 'survey.step_not_whole', step: name }))
        notMeasured.push({
          name,
          why: 'not read whole: DynamoDB left keys unprocessed and they were not all read before the deadline',
        })
        return
      }
      console.error(
        JSON.stringify({
          event: 'survey.step_failed',
          step: name,
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      notMeasured.push({ name, why: 'could not be read; the log says why' })
    }
  }

  /** A bounded COUNT of one index partition: the number, and whether it ran out inside the bound. */
  const count = async (indexName: string, pkName: string, pk: string) => {
    let total = 0
    let start: Item | undefined
    for (let page = 0; page < SURVEY_COUNT_PAGES; page += 1) {
      const result = await send((abortSignal) =>
        client.send(
          new QueryCommand({
            TableName: table('PAGE_TABLE'),
            IndexName: indexName,
            KeyConditionExpression: `${pkName} = :pk`,
            ExpressionAttributeValues: { ':pk': pk },
            Select: 'COUNT',
            Limit: SURVEY_COUNT_ROWS,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
          { abortSignal },
        ),
      )
      total += result.Count ?? 0
      start = result.LastEvaluatedKey as Item | undefined
      if (!start) return { total, complete: true }
    }
    return { total, complete: false }
  }
  const countScope = `up to ${SURVEY_COUNT_ROWS * SURVEY_COUNT_PAGES} rows`

  await step('pages', async () => {
    const found: SurveyIndicator[] = []
    for (const type of PAGE_TYPES) {
      for (const status of PAGE_STATUSES) {
        const { total, complete } = await count('byTypeStatus', 'typeStatusPk', pageTypeStatusPk(WORKSPACE_ID, type, status))
        found.push({
          name: `pages.${type}.${status}`,
          value: total,
          complete,
          approximate: true,
          scope: `${status} ${type}s, ${countScope}`,
          basis: 'the type-and-status index, which catches up a moment behind writes',
          items: [],
        })
      }
    }
    return found
  })

  await step('home', async () => {
    const named = await send((abortSignal) =>
      client.send(
        new GetCommand({
          TableName: table('PAGE_NAME_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, name: documentName(normalizeName('Home')) },
          ConsistentRead: true,
        }),
        { abortSignal },
      ),
    )
    const base = { name: 'home', complete: true, approximate: false, scope: 'the document titled Home', items: [] }
    if (!named.Item) {
      return [{ ...base, value: null, basis: 'its name row', note: 'there is no page titled Home' }]
    }
    const page = await send((abortSignal) =>
      client.send(
        new GetCommand({
          TableName: table('PAGE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, pageId: String(named.Item!.pageId) },
          ProjectionExpression: 'contentBytes, keywords, updatedAt',
          ConsistentRead: true,
        }),
        { abortSignal },
      ),
    )
    const links = Array.isArray(page.Item?.keywords) ? (page.Item!.keywords as unknown[]).length : 0
    return [
      {
        ...base,
        value: Number(page.Item?.contentBytes ?? 0),
        basis: 'its page row: the body’s size in bytes',
        items: [
          { label: 'keywords it links', value: links },
          { label: 'last changed', detail: page.Item?.updatedAt ? String(page.Item.updatedAt) : null },
        ],
      },
    ]
  })

  await step('largestPages', async () => {
    const result = await send((abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('PAGE_TABLE'),
          IndexName: 'bySize',
          KeyConditionExpression: 'sizePk = :pk',
          ExpressionAttributeValues: { ':pk': pageSizePk(WORKSPACE_ID) },
          ScanIndexForward: false,
          Limit: 3,
        }),
        { abortSignal },
      ),
    )
    const rows = result.Items ?? []
    return [
      {
        name: 'largestPages',
        value: rows.length > 0 ? Number(rows[0]!.contentBytes ?? 0) : null,
        complete: true,
        approximate: true,
        scope: 'the three largest pages',
        basis: 'the size index, which catches up a moment behind writes; the value is the largest, in bytes',
        items: rows.map((row) => ({ label: String(row.title), value: Number(row.contentBytes ?? 0) })),
      },
    ]
  })

  await step('indexPending', async () => {
    const { total, complete } = await count('byIndexPending', 'indexPendingPk', indexPendingPk(WORKSPACE_ID))
    return [
      {
        name: 'indexPending',
        value: total,
        complete,
        approximate: true,
        scope: `pages whose keyword index has not caught up with their current body, ${countScope}`,
        basis: 'the pending-index index; while it is above zero, link counts here and in pages_linking can be short',
        items: [],
      },
    ]
  })

  await step('wantedTitles', async () => {
    const result = await send((abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('KEYWORD_STAT_TABLE'),
          IndexName: 'byWanted',
          KeyConditionExpression: 'wantedPk = :pk',
          ExpressionAttributeValues: { ':pk': wantedPk(WORKSPACE_ID) },
          ScanIndexForward: false,
          Limit: SURVEY_WANTED_ROWS,
        }),
        { abortSignal },
      ),
    )
    const titles = (result.Items ?? []).filter(
      (row) => !KNOWN_PREFIXES.some((prefix) => String(row.keyword).startsWith(prefix)),
    )
    return [
      {
        name: 'wantedTitles',
        value: titles.length,
        complete: result.LastEvaluatedKey === undefined,
        approximate: true,
        scope: `the ${SURVEY_WANTED_ROWS} most recently linked keywords no document is titled; prefixed ones (${KNOWN_PREFIXES.join(' ')}) left out as search keywords`,
        basis: 'the wanted index, from keyword tallies that can lag or drift',
        items: titles.slice(0, SURVEY_ITEMS).map((row) => ({ label: String(row.keyword), value: Number(row.count ?? 0) })),
      },
    ]
  })

  await step('busyKeywords', async () => {
    const result = await send((abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('KEYWORD_STAT_TABLE'),
          IndexName: 'byRecentUse',
          KeyConditionExpression: 'vocabularyPk = :pk',
          ExpressionAttributeValues: { ':pk': vocabularyPk(WORKSPACE_ID) },
          ScanIndexForward: false,
          Limit: SURVEY_KEYWORD_ROWS,
        }),
        { abortSignal },
      ),
    )
    const rows = [...(result.Items ?? [])].sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0))
    return [
      {
        name: 'busyKeywords',
        value: rows.length > 0 ? Number(rows[0]!.count ?? 0) : null,
        complete: result.LastEvaluatedKey === undefined,
        approximate: true,
        scope: `the ${SURVEY_KEYWORD_ROWS} most recently linked keywords, most linked first; not every keyword`,
        basis: 'keyword tallies, which can lag or drift: pages_linking says what actually links one',
        items: rows.slice(0, SURVEY_ITEMS).map((row) => ({ label: String(row.keyword), value: Number(row.count ?? 0) })),
      },
    ]
  })

  await step('unlinkedRecentDocuments', async () => {
    const result = await send((abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('PAGE_TABLE'),
          IndexName: 'byTypeStatus',
          KeyConditionExpression: 'typeStatusPk = :pk',
          ExpressionAttributeValues: { ':pk': pageTypeStatusPk(WORKSPACE_ID, 'document', 'active') },
          ScanIndexForward: false,
          Limit: SURVEY_RECENT_DOCUMENTS,
        }),
        { abortSignal },
      ),
    )
    const documents = (result.Items ?? []).filter((row) => row.deletedAt === undefined)
    const unlinked: Item[] = []
    if (documents.length > 0) {
      const stats = await batchGet(
        table('KEYWORD_STAT_TABLE'),
        documents.map((row) => ({ workspaceId: WORKSPACE_ID, keyword: String(row.normalizedTitle) })),
      )
      const linked = new Map(stats.map((row) => [String(row.keyword), Number(row.count ?? 0)]))
      for (const row of documents) if ((linked.get(String(row.normalizedTitle)) ?? 0) === 0) unlinked.push(row)
    }
    return [
      {
        name: 'unlinkedRecentDocuments',
        value: unlinked.length,
        outOf: documents.length,
        complete: true,
        approximate: true,
        scope: `the ${documents.length} most recently changed active documents, of up to ${SURVEY_RECENT_DOCUMENTS}`,
        basis:
          'keyword tallies for their titles, which can lag or drift: list_pages unlinked lists more candidates, checked against what pages_linking reads — not a full list either',
        items: unlinked.slice(0, SURVEY_ITEMS).map((row) => ({ label: String(row.title), detail: String(row.updatedAt ?? '') })),
      },
    ]
  })

  await step('lastReview', async () => {
    const base = {
      name: 'lastReview',
      complete: true,
      approximate: true,
      scope: `the newest active comment of its own on ${GUIDE_TITLES.map((title) => JSON.stringify(title)).join(' or ')}, reading up to ${SURVEY_REVIEW_ROWS * SURVEY_REVIEW_PAGES} of its comments`,
      basis:
        'the guide asks a review to be recorded as a comment on it; a summary posted with an edit of the guide is not counted, and any other comment is, review or not',
      items: [] as SurveyItem[],
    }
    const guides = await batchGet(
      table('PAGE_NAME_TABLE'),
      GUIDE_TITLES.map((title) => ({ workspaceId: WORKSPACE_ID, name: documentName(normalizeName(title)) })),
      { ConsistentRead: true },
    )
    if (guides.length === 0) {
      return [{ ...base, value: null, note: LAST_REVIEW_NO_GUIDE }]
    }
    let newest: string | undefined
    for (const guide of guides) {
      // Newest first, past the summaries edits posted (#189), as far as the bound.
      let start: Item | undefined
      let found: string | undefined
      for (let page = 0; page < SURVEY_REVIEW_PAGES && found === undefined; page += 1) {
        const result = await send((abortSignal) =>
          client.send(
            new QueryCommand({
              TableName: table('COMMENT_TABLE'),
              IndexName: 'byPageActive',
              KeyConditionExpression: 'activeCommentPk = :pk',
              FilterExpression: 'attribute_not_exists(postedWithRevisionId)',
              ExpressionAttributeValues: { ':pk': activeCommentPk(WORKSPACE_ID, String(guide.pageId)) },
              ScanIndexForward: false,
              Limit: SURVEY_REVIEW_ROWS,
              ...(start ? { ExclusiveStartKey: start } : {}),
            }),
            { abortSignal },
          ),
        )
        const at = result.Items?.[0]?.createdAt
        if (typeof at === 'string') found = at
        start = result.LastEvaluatedKey as Item | undefined
        if (!start) break
      }
      // Comments left unread past the bound may hold one: not known, so not said.
      if (found === undefined && start) throw new NotWhole()
      if (found !== undefined && (newest === undefined || found > newest)) newest = found
    }
    if (newest === undefined) {
      return [{ ...base, value: null, note: 'unknown: no review has been recorded on the guide' }]
    }
    return [
      {
        ...base,
        value: null,
        items: [{ label: 'newest comment on the guide', detail: newest }],
        note: 'a time a comment of its own was left, not necessarily a review',
      },
    ]
  })

  /*
   * Active pages — open issues and documents — whose comments have run past
   * their body (#170): what a reorganisation could propose to fold in, for
   * whoever is asked to. Nothing here edits a page. Last, so the indicators
   * before it keep their time.
   *
   * The index does the first cut: of the most recently changed active pages of
   * each type, it hands back only those with at least `FOLD_SUGGESTED_AFTER`
   * active comments in all — fewer than that cannot have so many past the body.
   * Each of those, newest first and one after another, then costs two reads:
   * its body's revision, and a count on `byPageActive`, which holds active
   * comments only, so hidden ones and events never take up the rows read.
   *
   * What it did not get to, it hands back as a cursor: the index's own sort
   * key, `<changed at>#<pageId>`, which no two active pages share — a page is
   * in one type's partition, and its id is in the key — so "below this key" is
   * one place in the order of both. The next call reads below it, and only
   * this step. A type whose read stopped at its row bound is known only down to
   * where it stopped; nothing below the newest such point is checked, or
   * skipped, until a call reads below it.
   */
  await step('pagesPastBody', async () => {
    const before = bounds.pastBody?.before
    const lists: { type: string; rows: Item[]; stoppedAt?: string }[] = []
    for (const type of PAGE_TYPES) {
      const listed = await send((abortSignal) =>
        client.send(
          new QueryCommand({
            TableName: table('PAGE_TABLE'),
            IndexName: 'byTypeStatus',
            KeyConditionExpression: before ? 'typeStatusPk = :pk AND typeStatusSk < :before' : 'typeStatusPk = :pk',
            FilterExpression: 'activeCommentCount >= :least',
            ExpressionAttributeValues: {
              ':pk': pageTypeStatusPk(WORKSPACE_ID, type, 'active'),
              ':least': FOLD_SUGGESTED_AFTER,
              ...(before ? { ':before': before } : {}),
            },
            ScanIndexForward: false,
            Limit: SURVEY_PAST_BODY_ROWS,
          }),
          { abortSignal },
        ),
      )
      const last = listed.LastEvaluatedKey as Item | undefined
      lists.push({ type, rows: listed.Items ?? [], ...(last ? { stoppedAt: String(last.typeStatusSk) } : {}) })
    }
    const morePages = lists.filter((list) => list.stoppedAt !== undefined).map((list) => list.type)
    // Every row at or above the newest point a read stopped has been read, in both types.
    const known = lists.reduce<string | undefined>(
      (newest, list) => (list.stoppedAt !== undefined && (newest === undefined || list.stoppedAt > newest) ? list.stoppedAt : newest),
      undefined,
    )
    // Newest first across both types, as the index orders each.
    const candidates = lists
      .flatMap((list) => list.rows)
      // By code unit, as DynamoDB orders these ASCII keys, not by locale.
      .sort((a, b) => (String(a.typeStatusSk) < String(b.typeStatusSk) ? 1 : -1))
    const eligible = known === undefined ? candidates : candidates.filter((row) => String(row.typeStatusSk) >= known)
    const toCheck = eligible.slice(0, SURVEY_PAST_BODY_CHECKS)

    type Checked = { row: Item; count: number; whole: boolean }
    const checked: Checked[] = []
    let outOfTime = false
    for (const row of toCheck) {
      const pageId = String(row.pageId)
      const revisionId = String(row.currentRevisionId)
      const opened = await beforeDeadline(deadline, (abortSignal) =>
        client.send(
          new GetCommand({
            TableName: table('PAGE_REVISION_TABLE'),
            Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId },
            ProjectionExpression: 'createdAt',
            ConsistentRead: true,
          }),
          { abortSignal },
        ),
      )
      if (opened === OUT_OF_TIME) {
        outOfTime = true
        break
      }
      const revision = opened.Item
      if (!revision) throw new Error(`page ${pageId} names a revision that is not there`)
      const counted = await beforeDeadline(deadline, (abortSignal) =>
        client.send(
          new QueryCommand({
            TableName: table('COMMENT_TABLE'),
            IndexName: 'byPageActive',
            KeyConditionExpression: 'activeCommentPk = :pk AND commentSk >= :from',
            // One posted with the body says what the body is; it is not past it.
            FilterExpression: 'attribute_not_exists(postedWithRevisionId) OR postedWithRevisionId <> :revision',
            ExpressionAttributeValues: {
              ':pk': activeCommentPk(WORKSPACE_ID, pageId),
              ':from': String(revision.createdAt),
              ':revision': revisionId,
            },
            Select: 'COUNT',
            Limit: SURVEY_PAST_BODY_COMMENT_ROWS,
          }),
          { abortSignal },
        ),
      )
      if (counted === OUT_OF_TIME) {
        outOfTime = true
        break
      }
      checked.push({ row, count: counted.Count ?? 0, whole: counted.LastEvaluatedKey === undefined })
      // No more past their body than are listed: the cursor goes on below the
      // last page checked, so one found and not listed would never be seen.
      if (checked.filter((entry) => entry.count >= FOLD_SUGGESTED_AFTER).length >= SURVEY_ITEMS) break
    }
    if (toCheck.length > 0 && checked.length === 0) throw new OutOfTime()

    // Where the next call reads from: below the last page checked while known
    // ones are left; else below where a read stopped; else nowhere — all read.
    const next =
      checked.length < eligible.length
        ? String(checked[checked.length - 1]!.row.typeStatusSk)
        : known
    // Every page found past its body is listed: checking stops at SURVEY_ITEMS of them.
    const past = checked.filter((entry) => entry.count >= FOLD_SUGGESTED_AFTER).sort((a, b) => b.count - a.count)
    const notes: string[] = []
    if (outOfTime) {
      notes.push(`${toCheck.length - checked.length} of the ${toCheck.length} pages to check were not checked before the deadline`)
    } else if (candidates.length > checked.length) {
      notes.push(`${candidates.length - checked.length} more pages with ${FOLD_SUGGESTED_AFTER} or more comments were not checked in this call`)
    }
    if (morePages.length > 0) {
      notes.push(`only the ${SURVEY_PAST_BODY_ROWS} most recently changed active ${morePages.join(' and ')}s were read`)
    }
    if (next !== undefined) notes.push('pass cursor to survey_wiki as pastBodyCursor for the rest')
    return [
      {
        name: 'pagesPastBody',
        value: past.length,
        outOf: checked.length,
        complete: next === undefined && checked.every((entry) => entry.whole),
        approximate: true,
        scope:
          `${before ? 'past the cursor, ' : ''}the ${SURVEY_PAST_BODY_ROWS} most recently changed active pages of each type, keeping those with ${FOLD_SUGGESTED_AFTER} or more active comments; ` +
          `up to ${SURVEY_PAST_BODY_CHECKS} of them checked, newest first, stopping once ${SURVEY_ITEMS} are past their body; up to ${SURVEY_PAST_BODY_COMMENT_ROWS} comments read for each`,
        basis:
          `active comments after each page's current body, as read_page counts commentsSinceBody; a page is counted from ${FOLD_SUGGESTED_AFTER}, where comment_on_page suggests folding them in. ` +
          'Folding them into the body is an edit for whoever is asked to; nothing here changes a page',
        items: past.map((entry) => ({
          label:
            entry.row.type === 'issue'
              ? `#${String(entry.row.issueNumber)} ${String(entry.row.title)}`
              : String(entry.row.title),
          value: entry.count,
          detail: entry.whole ? null : 'at least: more comments past the body were not read',
        })),
        note: notes.length > 0 ? notes.join('; ') : null,
        cursor: next === undefined ? null : (bounds.pastBody?.seal ?? ((key: string) => key))(next),
      },
    ]
  })

  if (!bounds.only) notMeasured.push(...NOT_MEASURED)
  // Every field present, null where there is nothing, so the shape does not depend on the step.
  const uniform = indicators.map((entry) => ({
    ...entry,
    note: entry.note ?? null,
    outOf: entry.outOf ?? null,
    cursor: entry.cursor ?? null,
    items: entry.items.map((item) => ({ label: item.label, value: item.value ?? null, detail: item.detail ?? null })),
  }))
  return { observedAt, indicators: uniform, notMeasured }
}
