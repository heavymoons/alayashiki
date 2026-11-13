import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { extractKeywords } from '../../shared/wikitext'
import { keywordArgument, resolvePageField } from './page-resolvers'
import type { PageEvent, PageResolverDeps } from './page-resolvers'

/**
 * A keyword as a caller writes it, against how a body's own links are read.
 *
 * `pagesLinking` answers from the posting list, whose keywords were read out
 * of bodies — `[[X|label]]` as `x`, `#012` as `#12`. A caller who pastes the
 * link as it appears in a page has to land on the same row, or the backlinks
 * of a page come back empty for the way they were written.
 */
describe('a keyword as a caller may write it', () => {
  it.each([
    ['repo:github.com/o/r', 'repo:github.com/o/r'],
    ['  Design notes  ', 'Design notes'],
    ['[[Design notes]]', 'design notes'],
    ['[[Design notes|the notes]]', 'design notes'],
    ['#12', '#12'],
    ['#012', '#12'],
    ['[[#012]]', '#012'],
    ['[[#0]]', '#0'],
  ])('%s is %s', (raw, keyword) => {
    expect(keywordArgument(raw)).toBe(keyword)
  })

  /**
   * The same function on both sides, checked here as a property rather than
   * trusted: whatever a body declares by writing exactly `x`, asking with `x`
   * finds. `[[#012]]` is the case that drifted — a link's target is a title,
   * and reading it as an issue number searched a list nothing was ever in.
   */
  it.each([
    ['[[#012]]'],
    ['[[#0]]'],
    ['[[#12]]'],
    ['[[ a | b ]]'],
    ['[[Release #4]]'],
    ['[[ＡＢＣ]]'],
    ['[[ｆｏｏ|ラベル]]'],
    ['[[Ⅻ]]'],
    ['[[ Mixed CASE ]]'],
    ['  [[padded]]  '],
    ['#012'],
    ['#12'],
    ['#123456789'],
    ['#000000012'],
  ])('%s asks for exactly what a body writing it declares', (raw) => {
    const declared = extractKeywords(raw)
    expect(declared).toHaveLength(1)
    expect(keywordArgument(raw)).toBe(declared[0])
  })

  it('refuses nothing at all, and what a body would not have declared', () => {
    expect(() => keywordArgument('   ')).toThrow(/name a keyword/)
    expect(() => keywordArgument('[[ ]]')).toThrow(/name a keyword/)
    expect(() => keywordArgument('[[ |label]]')).toThrow(/name a keyword/)
    expect(() => keywordArgument('#0')).toThrow(/#0/)
    expect(() => keywordArgument('#000')).toThrow(/#0/)
    expect(() => keywordArgument('#1234567890')).toThrow(/nine digits/)
    // Ten digits with the zeros, which a body does not read as `#12` either.
    expect(() => keywordArgument('#0000000012')).toThrow(/nine digits/)
    for (const raw of ['   ', '[[ ]]', '[[ |label]]', '#0', '#000', '#1234567890', '#0000000012']) {
      expect(extractKeywords(raw)).toEqual([])
    }
  })

  it('refuses more than one link, or a link with brackets inside, rather than reading part of it', () => {
    expect(() => keywordArgument('[[a]] [[b]]')).toThrow(/one link/)
    expect(() => keywordArgument('[[a[b]]')).toThrow(/one link/)
    expect(() => keywordArgument('[[a\nb]]')).toThrow(/one link/)
  })
})

/**
 * How `listDerivedPages` reads its arguments (#196): one of `list`, `prefix`
 * and `contains`, and what each asks the table for. A fake client stands in
 * for DynamoDB, recording the query it is sent; the integration tests read
 * the real index.
 */
describe('listDerivedPages arguments', () => {
  const sent: Record<string, unknown>[] = []
  // The titles the partition answers with, as `byTitle` holds them.
  const rows = ['abc one', 'b abc', 'xyz', 'ab c']
  const deps: PageResolverDeps = {
    client: {
      send: vi.fn(async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input)
        return { Items: rows.map((normalizedTitle) => ({ pageId: normalizedTitle, title: normalizedTitle, normalizedTitle })) }
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => undefined,
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  }
  const list = (args: Record<string, unknown>) =>
    resolvePageField(deps, { fieldName: 'listDerivedPages', arguments: args } as unknown as PageEvent<never>)
  const pkOf = (input: Record<string, unknown>) =>
    String((input.ExpressionAttributeValues as Record<string, unknown>)[':pk'])

  beforeAll(() => {
    process.env.PAGE_TABLE ??= 'Page-unit'
  })
  beforeEach(() => {
    sent.length = 0
  })

  it.each([
    [{ list: 'recent', contains: 'a' }],
    [{ prefix: 'a', contains: 'a' }],
    [{ list: 'recent', prefix: 'a', contains: 'a' }],
    [{}],
    [{ contains: '' }],
    [{ contains: '   ' }],
    // An ideographic space, which normalising folds to a space and trims.
    [{ contains: '　' }],
    [{ list: 'contains' }],
    [{ list: 'prefix' }],
    [{ list: 'recent', type: 'issue' }],
    [{ contains: 'a', type: 'page' }],
  ])('refuses %j as invalid, before reading anything', async (args) => {
    await expect(list(args)).rejects.toThrow(/^invalid: /)
    expect(sent).toEqual([])
  })

  it('reads byTitle for one type in title order, and keeps the titles that contain the string, normalised as titles are', async () => {
    const answer = (await list({ contains: ' ＡＢｃ ', type: 'issue' })) as {
      pages: { title: string }[]
      scanned: number
    }
    expect(answer.pages.map((page) => page.title)).toEqual(['abc one', 'b abc'])
    expect(answer.scanned).toBe(4)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ IndexName: 'byTitle', KeyConditionExpression: 'titlePk = :pk', ScanIndexForward: true })
    // DynamoDB refuses a FilterExpression on the index's sort key.
    expect(sent[0]).not.toHaveProperty('FilterExpression')
    expect(pkOf(sent[0]!)).toMatch(/#TYPE#issue$/)
  })

  it('lists documents by default, and says scanned for contains but not for a prefix', async () => {
    expect(await list({ contains: 'nothing has this' })).toMatchObject({ pages: [], scanned: 4 })
    expect(pkOf(sent[0]!)).toMatch(/#TYPE#document$/)
    const prefixed = (await list({ prefix: 'x' })) as { pages: unknown[]; scanned?: number }
    expect(prefixed.pages).toHaveLength(4)
    expect(prefixed.scanned).toBeUndefined()
  })
})
