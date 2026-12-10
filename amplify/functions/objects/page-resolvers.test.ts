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
    // A keyword narrows the two issue lists alone (#336), and below it needs one.
    [{ list: 'recent', keyword: 'a' }],
    [{ contains: 'a', keyword: 'a' }],
    [{ list: 'active', includeDescendants: true }],
    [{ list: 'open_issues', includeDescendants: true }],
    [{ list: 'open_issues', keyword: '   ' }],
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

/**
 * The issue lists narrowed by a keyword (#336), and the open issues' keywords
 * counted, against a fake `byTypeStatus` partition; the integration tests read
 * the real index.
 */
describe('issue lists by keyword', () => {
  const sent: Record<string, unknown>[] = []
  const issues = [
    { pageId: 'a', keywords: ['project/a', '#3'] },
    { pageId: 'ab', keywords: ['project/ab'] },
    { pageId: 'a-x', keywords: ['project/a/x', 'project/a', 'other'] },
    { pageId: 'none' },
  ]
  const deps: PageResolverDeps = {
    client: {
      send: vi.fn(async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input)
        const page = command.input.ExclusiveStartKey ? issues.slice(2) : issues.slice(0, 2)
        return {
          Items: page.map((row) => ({ ...row, title: row.pageId, type: 'issue', status: 'active' })),
          ...(command.input.ExclusiveStartKey ? {} : { LastEvaluatedKey: { pageId: 'ab' } }),
        }
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => undefined,
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  }
  const ask = (fieldName: string, args: Record<string, unknown>) =>
    resolvePageField(deps, { fieldName, arguments: args } as unknown as PageEvent<never>) as Promise<{
      pages: { pageId: string }[]
      scanned: number
      cursor?: string
    }>
  const ids = (answer: { pages: { pageId: string }[] }) => answer.pages.map((page) => page.pageId)

  beforeAll(() => {
    process.env.PAGE_TABLE ??= 'Page-unit'
  })
  beforeEach(() => {
    sent.length = 0
  })

  it('keeps the exact keyword, normalised, and carries on past an empty page', async () => {
    const first = await ask('listDerivedPages', { list: 'open_issues', keyword: '[[Project/A]]' })
    expect(ids(first)).toEqual(['a'])
    expect(first.scanned).toBe(2)
    expect(sent[0]).toMatchObject({ IndexName: 'byTypeStatus', ScanIndexForward: false })
    expect(sent[0]).not.toHaveProperty('FilterExpression')
    const second = await ask('listDerivedPages', { list: 'open_issues', keyword: 'project/a', cursor: first.cursor })
    expect(ids(second)).toEqual(['a-x'])
    expect(second.cursor).toBeUndefined()
    expect(sent[1]!.ExclusiveStartKey).toEqual({ pageId: 'ab' })
  })

  it('takes the keywords below it with includeDescendants, never one that only begins the same', async () => {
    const first = await ask('listDerivedPages', { list: 'closed_issues', keyword: 'project/a', includeDescendants: true })
    expect(ids(first)).toEqual(['a'])
    expect(String((sent[0]!.ExpressionAttributeValues as Record<string, unknown>)[':pk'])).toMatch(/#STATUS#inactive$/)
    const empty = await ask('listDerivedPages', { list: 'open_issues', keyword: 'project/x' })
    expect(empty).toMatchObject({ pages: [], scanned: 2 })
    expect(empty.cursor).toBeDefined()
  })

  it('refuses a cursor under another status, keyword, below setting or the unfiltered list', async () => {
    const { cursor } = await ask('listDerivedPages', { list: 'open_issues', keyword: 'project/a' })
    sent.length = 0
    for (const args of [
      { list: 'closed_issues', keyword: 'project/a', cursor },
      { list: 'open_issues', keyword: 'project/ab', cursor },
      { list: 'open_issues', keyword: 'project/a', includeDescendants: true, cursor },
      { list: 'open_issues', cursor },
    ]) {
      await expect(ask('listDerivedPages', args)).rejects.toThrow(/^invalid: .*cursor/)
    }
    expect(sent).toEqual([])
  })

  it('counts the open issues per keyword by batch, reading keywords alone and leaving out #12', async () => {
    const first = (await ask('countOpenIssueKeywords', {})) as unknown as {
      counts: { keyword: string; count: number }[]
      issues: number
      cursor?: string
    }
    expect(sent[0]).toMatchObject({ IndexName: 'byTypeStatus', ProjectionExpression: '#keywords' })
    expect(first.issues).toBe(2)
    expect(first.counts).toEqual([
      { keyword: 'project/a', count: 1 },
      { keyword: 'project/ab', count: 1 },
    ])
    const second = (await ask('countOpenIssueKeywords', { cursor: first.cursor })) as unknown as typeof first
    expect(second.cursor).toBeUndefined()
    expect(second.counts).toEqual([
      { keyword: 'project/a/x', count: 1 },
      { keyword: 'project/a', count: 1 },
      { keyword: 'other', count: 1 },
    ])
  })
})

/**
 * Who `redactPageHistory` refuses before anything of the page is read (#231).
 *
 * The transaction is the authority — the integration tests hold that — and
 * this is the early answer: a member who is not an administrator is told
 * `forbidden:` rather than which of the ids they named exist, and an IAM
 * caller that did not name its key is refused rather than trusted.
 */
describe('redactPageHistory, before anything is read', () => {
  const sent: unknown[] = []
  const deps = (role: string): PageResolverDeps => ({
    client: {
      send: vi.fn(async (command: unknown) => {
        sent.push(command)
        return {}
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => ({ memberId: 'actor', role, status: 'active' }),
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  })
  const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }
  const redact = (role: string, args: Record<string, unknown>, identity: Record<string, string> = { sub: 'actor' }) =>
    resolvePageField(deps(role), { fieldName: 'redactPageHistory', arguments: args, identity } as unknown as PageEvent<never>)

  beforeEach(() => {
    sent.length = 0
  })

  it('refuses a member who is not an administrator as forbidden', async () => {
    await expect(redact('member', { pageId: 'p-1', revisionIds: ['r-1'] })).rejects.toThrow(/^forbidden: /)
    expect(sent).toEqual([])
  })

  it('refuses an agent that names no key, or an empty one, as forbidden', async () => {
    await expect(redact('admin', { pageId: 'p-1', revisionIds: ['r-1'] }, AGENT)).rejects.toThrow(/^forbidden: /)
    await expect(redact('admin', { pageId: 'p-1', revisionIds: ['r-1'], credential: '' }, AGENT)).rejects.toThrow(
      /^forbidden: /,
    )
    expect(sent).toEqual([])
  })

  it.each([
    [{ pageId: '', revisionIds: ['r-1'] }],
    [{ pageId: 'p-1' }],
    [{ pageId: 'p-1', revisionIds: [], commentSks: [] }],
    [{ pageId: 'p-1', revisionIds: [''] }],
    [{ pageId: 'p-1', revisionIds: Array.from({ length: 20 }, (_, i) => `r-${i}`), commentSks: Array.from({ length: 6 }, (_, i) => `c-${i}`) }],
  ])('refuses %j as invalid, before reading anything', async (args) => {
    await expect(redact('admin', args)).rejects.toThrow(/^invalid: /)
    expect(sent).toEqual([])
  })
})

/** The same early answers for a file's purge (#231), which is held to what a redaction is. */
describe('purgePageFile, before anything is read', () => {
  const sent: unknown[] = []
  const deps = (role: string): PageResolverDeps => ({
    client: {
      send: vi.fn(async (command: unknown) => {
        sent.push(command)
        return {}
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => ({ memberId: 'actor', role, status: 'active' }),
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  })
  const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }
  const FILE = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const purge = (role: string, args: Record<string, unknown>, identity: Record<string, string> = { sub: 'actor' }) =>
    resolvePageField(deps(role), { fieldName: 'purgePageFile', arguments: args, identity } as unknown as PageEvent<never>)

  beforeEach(() => {
    sent.length = 0
  })

  it('refuses a member who is not an administrator as forbidden', async () => {
    await expect(purge('member', { fileId: FILE })).rejects.toThrow(/^forbidden: /)
    expect(sent).toEqual([])
  })

  it('refuses an agent that names no key, or an empty one, as forbidden', async () => {
    await expect(purge('admin', { fileId: FILE }, AGENT)).rejects.toThrow(/^forbidden: /)
    await expect(purge('admin', { fileId: FILE, credential: '' }, AGENT)).rejects.toThrow(/^forbidden: /)
    expect(sent).toEqual([])
  })

  it('refuses an empty fileId as invalid, and one that is not an id as notFound, before reading anything', async () => {
    await expect(purge('admin', { fileId: ' ' })).rejects.toThrow(/^invalid: /)
    await expect(purge('admin', { fileId: 'not-an-id' })).rejects.toThrow(/^notFound: /)
    expect(sent).toEqual([])
  })
})

/** The same early answers for a deleted page's purge (#231). */
describe('purgePage, before anything is read', () => {
  const sent: unknown[] = []
  const deps = (role: string): PageResolverDeps => ({
    client: {
      send: vi.fn(async (command: unknown) => {
        sent.push(command)
        return {}
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => ({ memberId: 'actor', role, status: 'active' }),
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  })
  const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }
  const purge = (role: string, args: Record<string, unknown>, identity: Record<string, string> = { sub: 'actor' }) =>
    resolvePageField(deps(role), { fieldName: 'purgePage', arguments: args, identity } as unknown as PageEvent<never>)

  beforeEach(() => {
    sent.length = 0
  })

  it('refuses a member who is not an administrator as forbidden', async () => {
    await expect(purge('member', { pageId: 'p-1' })).rejects.toThrow(
      /^forbidden: only an active administrator of this workspace can purge a page$/,
    )
    expect(sent).toEqual([])
  })

  it('refuses an agent that names no key, or an empty one, as forbidden', async () => {
    await expect(purge('admin', { pageId: 'p-1' }, AGENT)).rejects.toThrow(/^forbidden: /)
    await expect(purge('admin', { pageId: 'p-1', credential: '' }, AGENT)).rejects.toThrow(/^forbidden: /)
    expect(sent).toEqual([])
  })

  it('refuses an empty pageId as invalid before reading anything', async () => {
    await expect(purge('admin', { pageId: ' ' })).rejects.toThrow(/^invalid: /)
    expect(sent).toEqual([])
  })
})

/**
 * The `active` list (#266): which index it reads, chosen by the cursor when
 * there is one and by the sweep's mark when there is not — so a list begun on
 * the fallback is never continued on the other index, and no page written
 * before #266 is left out while the sweep has not finished.
 */
describe('the active list', () => {
  const asked: { index?: string; start?: unknown; workspaceReads: number } = { workspaceReads: 0 }
  let filled = false
  const deps: PageResolverDeps = {
    client: {
      send: vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (command.constructor.name === 'GetCommand') {
          asked.workspaceReads += 1
          return { Item: filled ? { activeOrderFilledAt: '2026-11-01T00:00:00.000Z' } : { workspaceId: 'w' } }
        }
        asked.index = String(command.input.IndexName)
        asked.start = command.input.ExclusiveStartKey
        expect(command.input.ScanIndexForward).toBe(false)
        return {
          Items: [{ pageId: 'p-1', type: 'document', status: 'active', title: 'A', lastActiveAt: '2026-11-02T00:00:00.000Z' }],
        }
      }),
    } as unknown as DynamoDBDocumentClient,
    requireMember: async () => undefined,
    actorOf: () => 'actor',
    agentOf: () => undefined,
    workspaceRef: async () => 'ref-unit',
  }
  const list = (args: Record<string, unknown>) =>
    resolvePageField(deps, { fieldName: 'listDerivedPages', arguments: { list: 'active', ...args } } as unknown as PageEvent<never>)

  beforeAll(() => {
    process.env.PAGE_TABLE ??= 'Page-unit'
  })
  beforeEach(() => {
    asked.index = undefined
    asked.start = undefined
    asked.workspaceReads = 0
  })

  // Each case names a Workspace table of its own, so the mark remembered in one is not another's.
  it('reads byTypeStatus, newest change first, until the sweep has marked every page placed', async () => {
    process.env.WORKSPACE_TABLE = 'Workspace-unit-waiting'
    filled = false
    const answer = (await list({})) as { pages: { lastActiveAt?: string }[] }
    expect(asked.index).toBe('byTypeStatus')
    expect(answer.pages[0]!.lastActiveAt).toBe('2026-11-02T00:00:00.000Z')
    // Not remembered: the next look reads the mark again.
    await list({})
    expect(asked.workspaceReads).toBe(2)
  })

  it('reads byTypeActive once the mark is there, and remembers having seen it', async () => {
    process.env.WORKSPACE_TABLE = 'Workspace-unit-filled'
    filled = true
    await list({})
    expect(asked.index).toBe('byTypeActive')
    await list({})
    expect(asked.workspaceReads).toBe(1)
  })

  it('continues a cursor on the index that issued it, whatever the mark says', async () => {
    const { sealCursor } = await import('../../shared/decisions')
    process.env.WORKSPACE_TABLE = 'Workspace-unit-cursor'
    filled = true
    const old = { workspaceId: 'w', pageId: 'p-0', typeStatusPk: 'pk', typeStatusSk: 'sk' }
    await list({ cursor: sealCursor('ref-unit', old) })
    expect(asked).toMatchObject({ index: 'byTypeStatus', start: old, workspaceReads: 0 })

    filled = false
    const next = { workspaceId: 'w', pageId: 'p-0', typeStatusPk: 'pk', typeActiveSk: 'sk' }
    await list({ cursor: sealCursor('ref-unit', next) })
    expect(asked).toMatchObject({ index: 'byTypeActive', start: next, workspaceReads: 0 })
  })

  it('takes no type, as recent does not', async () => {
    await expect(list({ type: 'issue' })).rejects.toThrow(/^invalid: /)
  })
})
