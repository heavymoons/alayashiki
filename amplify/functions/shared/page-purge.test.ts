import { describe, expect, it } from 'vitest'

import { PAGE_PURGE_REVISION_BATCH, MAX_TRANSACT_ACTIONS } from '../../shared/constants'
import {
  commentSteps,
  decideInput,
  deletesDoneInput,
  keepLinkedRowInput,
  keywordDeleteInput,
  markSteps,
  pagePurgeNote,
  purgeKeywordsOf,
  revisionSteps,
  roundDeleteInput,
  scanPageInput,
  startRoundInput,
} from './page-purge'

/**
 * The transactions a whole page's purge sends (#231), as they are assembled:
 * what each holds and what each writes, at the level the purge's promises
 * live at. What DynamoDB does with them is `objects/page-purge.integration.test.ts`.
 *
 * The one ordering that matters most is held here: the names a revision's
 * text declares go onto the page row in the same transaction that empties the
 * text, so no stop between two writes can leave text gone whose names nobody
 * recorded.
 */
// Set when the file loads, not in `beforeAll`: some steps below are built in
// a `describe` body, which runs while the file is collected — before any hook.
// The module reads a table's name when a step is built, not when it is imported.
for (const variable of [
  'PAGE_TABLE',
  'PAGE_REVISION_TABLE',
  'COMMENT_TABLE',
  'KEYWORD_STAT_TABLE',
  'PAGE_KEYWORD_TABLE',
  'PAGE_FILE_TABLE',
  'WORKSPACE_TABLE',
  'MEMBER_TABLE',
  'API_KEY_TABLE',
  'AUDIT_EVENT_TABLE',
]) {
  process.env[variable] = `${variable}-unit`
}

const now = '2026-11-21T00:00:00.000Z'
type Update = { TableName: string; UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> }

describe('which names a purge records', () => {
  it("takes every link a body makes, normalised, and a document's title", () => {
    expect(purgeKeywordsOf({ type: 'document', title: '  Secret Title ', content: 'see [[Unique-Link]] and [[b|label]]' })).toEqual([
      'unique-link',
      'b',
      'secret title',
    ])
  })

  it("leaves out issue references, which have no tally row, and an issue's title, which is no keyword", () => {
    expect(purgeKeywordsOf({ type: 'issue', title: 'An issue', content: 'about #12 and [[#007]] and [[x]]' })).toEqual(['x'])
  })

  it('takes nothing from an empty, redacted body and gives no empty title', () => {
    expect(purgeKeywordsOf({ type: 'document', title: '', content: '' })).toEqual([])
  })
})

describe('the mark', () => {
  const redactor = { actorId: 'admin-1', caller: { via: 'key' as const, tokenHash: 'hash-1' } }
  const steps = markSteps({ pageId: 'p-1', type: 'document', title: 'secret title', redactor, now, clock: now, eventId: 'e-1' })

  it('holds the caller, the key, the hold, the page and the audit row in one transaction', () => {
    expect(steps.map((step) => step.role)).toEqual(['member', 'apiKey', 'workspace', 'page', 'audit'])
  })

  it('marks only a deleted page not already marked, moves its time strictly forward, and takes its title out', () => {
    const page = steps[3]!.action.Update as unknown as Update
    expect(page.ConditionExpression).toContain('attribute_exists(deletedAt)')
    expect(page.ConditionExpression).toContain('attribute_not_exists(purgeState)')
    expect(page.ConditionExpression).toContain('updatedAt < :now')
    expect(page.UpdateExpression).toContain('purgeState = :purging')
    expect(page.UpdateExpression).toContain('title = :empty')
    // Removed, not emptied: it is an index's sort key.
    expect(page.UpdateExpression).toContain('REMOVE normalizedTitle')
    expect(page.UpdateExpression).toContain('historyRedactedAt = :now')
    expect(page.UpdateExpression).toContain('filesPurgedAt = :now')
    expect(page.UpdateExpression).toContain('ADD writeCount :one, purgeKeywords :title')
    expect(page.ExpressionAttributeValues[':title']).toEqual(new Set(['secret title']))
  })

  it('records no title for an issue', () => {
    const issue = markSteps({ pageId: 'p-1', type: 'issue', redactor, now, clock: now, eventId: 'e-1' })
    const page = issue[3]!.action.Update as unknown as Update
    expect(page.UpdateExpression).not.toContain('purgeKeywords')
    expect(page.ExpressionAttributeValues).not.toHaveProperty(':title')
  })

  it('leaves an audit row of who and which page, and never the title', () => {
    const audit = steps[4]!.action.Put!.Item as Record<string, unknown>
    expect(audit).toMatchObject({ action: 'purge', objectId: 'p-1', actorId: 'admin-1', note: pagePurgeNote('document') })
    expect(JSON.stringify(audit)).not.toContain('secret')
    expect(JSON.stringify(audit)).not.toContain('hash-1')
  })
})

describe('a batch of revisions', () => {
  const ids = Array.from({ length: PAGE_PURGE_REVISION_BATCH }, (_, i) => `r-${i}`)
  const steps = revisionSteps({ pageId: 'p-1', revisionIds: ids, keywords: ['unique-link', 'secret title'], actorId: 'admin-1', now })

  it('records the names and empties the revisions in the same transaction', () => {
    expect(steps.map((step) => step.role)).toEqual(['page', ...ids.map(() => 'revision')])
    const page = steps[0]!.action.Update as unknown as Update
    expect(page.UpdateExpression).toBe('ADD writeCount :one, purgeKeywords :names')
    expect(page.ExpressionAttributeValues[':names']).toEqual(new Set(['unique-link', 'secret title']))
    // The page row is held being purged by the same update, not by a check beside it.
    expect(page.ConditionExpression).toBe('purgeState = :purging')
    expect(steps.length).toBeLessThanOrEqual(MAX_TRANSACT_ACTIONS)
  })

  it('empties each revision as a redaction does, once', () => {
    const revision = steps[1]!.action.Update as unknown as Update
    expect(revision.TableName).toBe('PAGE_REVISION_TABLE-unit')
    expect(revision.UpdateExpression).toContain('content = :empty, title = :empty, contentBytes = :zero')
    expect(revision.UpdateExpression).toContain('redactedAt = :now')
    expect(revision.ConditionExpression).toContain('attribute_not_exists(redactedAt)')
  })

  it('adds no empty set when the revisions declared nothing', () => {
    const page = revisionSteps({ pageId: 'p-1', revisionIds: ['r-1'], keywords: [], actorId: 'a', now })[0]!.action
      .Update as unknown as Update
    expect(page.UpdateExpression).toBe('ADD writeCount :one')
    expect(page.ExpressionAttributeValues).not.toHaveProperty(':names')
  })
})

describe('a batch of comments', () => {
  it('empties and hides each, and moves the active count down by the active ones', () => {
    const steps = commentSteps({
      pageId: 'p-1',
      comments: [
        { commentSk: 'c-1', status: 'active' },
        { commentSk: 'c-2', status: 'inactive' },
      ],
      actorId: 'admin-1',
      now,
    })
    expect(steps.map((step) => step.role)).toEqual(['page', 'comment', 'comment'])
    const page = steps[0]!.action.Update as unknown as Update
    expect(page.UpdateExpression).toBe('ADD activeCommentCount :minus, writeCount :one')
    expect(page.ExpressionAttributeValues[':minus']).toBe(-1)
    const comment = steps[1]!.action.Update as unknown as Update
    expect(comment.UpdateExpression).toContain('body = :empty, #status = :inactive')
    expect(comment.UpdateExpression).toContain('REMOVE activeCommentPk')
    expect(comment.ConditionExpression).toContain('kind = :comment')
    expect(comment.ConditionExpression).toContain('attribute_not_exists(redactedAt)')
  })
})

describe("a keyword's tally row", () => {
  it('is deleted only when it is there, counts no link and names no document', () => {
    const input = keywordDeleteInput('unique-link')
    expect(input.Key).toEqual({ workspaceId: 'ws-default', keyword: 'unique-link' })
    expect(input.ConditionExpression).toBe(
      'attribute_exists(keyword) AND (attribute_not_exists(#count) OR #count = :zero)' +
        ' AND (attribute_not_exists(hasDocument) OR hasDocument = :false)',
    )
    expect(input.ExpressionAttributeValues).toEqual({ ':zero': 0, ':false': false })
  })
})

describe('a round of settling the names', () => {
  const inRound = 'purgeState = :purging AND purgeRound = :round'

  it('R1 moves every waiting name into the round in one update, only when no round is in progress', () => {
    const input = startRoundInput('p-1', 'round-1')
    expect(input.Key).toEqual({ workspaceId: 'ws-default', pageId: 'p-1' })
    expect(input.UpdateExpression).toBe('SET purgeSettling = purgeKeywords, purgeRound = :round REMOVE purgeKeywords')
    expect(input.ConditionExpression).toBe(
      'purgeState = :purging AND attribute_not_exists(purgeRound) AND attribute_not_exists(purgeSettling)' +
        ' AND attribute_exists(purgeKeywords)',
    )
    expect(input.ExpressionAttributeValues).toEqual({ ':purging': 'purging', ':round': 'round-1' })
  })

  it('R2 deletes a row only while the round is this one and its deletes are not marked done, then marks them', () => {
    const { TransactItems } = roundDeleteInput('p-1', 'round-1', 'unique-link')
    expect(TransactItems).toHaveLength(2)
    const check = TransactItems[0]!.ConditionCheck!
    expect(check.TableName).toBe('PAGE_TABLE-unit')
    expect(check.ConditionExpression).toBe(`${inRound} AND attribute_not_exists(purgeDeletesDone)`)
    expect(check.ExpressionAttributeValues).toEqual({ ':purging': 'purging', ':round': 'round-1' })
    // The delete itself is the one held to the row counting nothing and titling nothing.
    expect(TransactItems[1]!.Delete).toEqual(keywordDeleteInput('unique-link'))

    const marked = deletesDoneInput('p-1', 'round-1')
    expect(marked.UpdateExpression).toBe('SET purgeDeletesDone = :true')
    expect(marked.ConditionExpression).toBe(inRound)
  })

  it('R3 records one page of the scan, held to the cursor the call started it from', () => {
    const first = scanPageInput({ pageId: 'p-1', round: 'round-1', next: '{"k":"1"}', linked: ['shared'], linkedFrom: ['p-2'] })
    expect(first.UpdateExpression).toBe(
      'SET purgeScanCursor = :next ADD purgeKeywordsKept :kept, purgeLinkedFrom :pages DELETE purgeSettling :linked',
    )
    expect(first.ConditionExpression).toBe(
      `${inRound} AND purgeDeletesDone = :true AND attribute_not_exists(purgeScanDone) AND attribute_not_exists(purgeScanCursor)`,
    )
    expect(first.ExpressionAttributeValues).toEqual({
      ':purging': 'purging',
      ':round': 'round-1',
      ':true': true,
      ':next': '{"k":"1"}',
      ':kept': 1,
      ':linked': new Set(['shared']),
      ':pages': new Set(['p-2']),
    })

    const last = scanPageInput({ pageId: 'p-1', round: 'round-1', from: '{"k":"1"}', linked: [], linkedFrom: [] })
    expect(last.UpdateExpression).toBe('SET purgeScanDone = :true REMOVE purgeScanCursor')
    expect(last.ConditionExpression).toMatch(/ AND purgeScanCursor = :from$/)
    expect(last.ExpressionAttributeValues).toEqual({ ':purging': 'purging', ':round': 'round-1', ':true': true, ':from': '{"k":"1"}' })
  })

  it('R4 ends the round in one update: titled names counted, unsettled ones put back, every round attribute removed', () => {
    const input = decideInput({ pageId: 'p-1', round: 'round-1', titled: 1, back: ['counted'] })
    expect(input.UpdateExpression).toBe(
      'REMOVE purgeSettling, purgeRound, purgeDeletesDone, purgeScanCursor, purgeScanDone' +
        ' ADD purgeKeywordsKept :titled, purgeKeywords :back',
    )
    expect(input.ConditionExpression).toBe(`${inRound} AND purgeScanDone = :true`)
    expect(input.ExpressionAttributeValues).toMatchObject({ ':titled': 1, ':back': new Set(['counted']) })

    const plain = decideInput({ pageId: 'p-1', round: 'round-1', titled: 0, back: [] })
    expect(plain.UpdateExpression).toBe('REMOVE purgeSettling, purgeRound, purgeDeletesDone, purgeScanCursor, purgeScanDone')
    expect(plain.ExpressionAttributeValues).not.toHaveProperty(':titled')
    expect(plain.ExpressionAttributeValues).not.toHaveProperty(':back')
  })

  it('R3 makes a linked name its row again only fenced by the round and the cursor its scan page was read from', () => {
    const input = keepLinkedRowInput({ pageId: 'p-1', round: 'round-1', from: '{"k":"1"}', keyword: 'shared', links: 1, now })
    expect(input.TransactItems).toHaveLength(2)
    const fence = input.TransactItems[0]!.ConditionCheck!
    expect(fence.TableName).toBe('PAGE_TABLE-unit')
    expect(fence.ConditionExpression).toBe(
      `${inRound} AND purgeDeletesDone = :true AND attribute_not_exists(purgeScanDone)` +
        ' AND contains(purgeSettling, :keyword) AND purgeScanCursor = :from',
    )
    expect(fence.ExpressionAttributeValues).toMatchObject({ ':round': 'round-1', ':keyword': 'shared', ':from': '{"k":"1"}' })
    const row = input.TransactItems[1]!.Update!
    expect(row.TableName).toBe('KEYWORD_STAT_TABLE-unit')
    expect(row.ConditionExpression).toBe('attribute_not_exists(keyword)')

    const first = keepLinkedRowInput({ pageId: 'p-1', round: 'round-1', keyword: 'shared', links: 1, now })
    expect(first.TransactItems[0]!.ConditionCheck!.ConditionExpression).toMatch(/ AND attribute_not_exists\(purgeScanCursor\)$/)
    expect(first.TransactItems[0]!.ConditionCheck!.ExpressionAttributeValues).not.toHaveProperty(':from')
  })
})
