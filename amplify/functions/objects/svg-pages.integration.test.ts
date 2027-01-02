import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { workspacePageId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * SVG pages (#339) through the objects handler, against a real DynamoDB:
 * the format chosen on create, kept on an edit that names none, changed by one
 * that names it, recorded per revision and read back from each — and the
 * keywords of a drawing read from its `<title>` and `<desc>` alone, while a
 * Markdown page's link to the drawing's title finds it as it finds any
 * document.
 */
const suffix = `svg${Date.now()}`
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)

type Answer = Record<string, unknown>
type Handler = (event: unknown) => Promise<Answer>
let handler: Handler
const member = 'member-svg'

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
const query = (field: string, args: Record<string, unknown>) => call('Query', field, args)
const mutate = (field: string, args: Record<string, unknown>) => call('Mutation', field, args)

const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message)
  }
  throw new Error('it was not refused')
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`
type Written = { pageId: string; revisionId: string; indexed: boolean }

const drawing = (keyword: string, caption: string) =>
  `<svg viewBox="0 0 640 360"><title>Show heading</title><desc>[[${keyword}]]</desc>` +
  `<text id="headline" x="40" y="200">${caption}</text></svg>`

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)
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
}, 120_000)

afterAll(async () => {
  if (!available) return
  await dropTables(localClient(), suffix)
})

const revisionRow = async (pageId: string, revisionId: string) =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('PageRevision', suffix),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId },
      }),
    )
  ).Item!

describe.skipIf(!available)('a page’s format', () => {
  it('is Markdown when a create names none, and recorded as no field', async () => {
    const created = (await mutate('writePage', { title: unique('plain'), content: '# Heading' })) as unknown as Written
    const opened = await query('readPage', { pageId: created.pageId })
    expect(opened.format).toBe('markdown')
    expect(await revisionRow(created.pageId, created.revisionId)).not.toHaveProperty('format')
  })

  it('is kept by an edit that names none, changed by one that does, and read back per revision', async () => {
    const keyword = `topic:${Math.random().toString(36).slice(2, 8)}`
    const created = (await mutate('writePage', {
      title: unique('drawing'),
      content: drawing(keyword, 'First'),
      format: 'svg',
    })) as unknown as Written
    expect((await revisionRow(created.pageId, created.revisionId)).format).toBe('svg')

    // An edit that sends only the body keeps the drawing a drawing.
    const kept = (await mutate('writePage', {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: drawing(keyword, 'Second'),
    })) as unknown as Written
    expect((await query('readPage', { pageId: created.pageId })).format).toBe('svg')

    // One that names Markdown turns it into Markdown from that revision on.
    const text = (await mutate('writePage', {
      pageId: created.pageId,
      expectedRevisionId: kept.revisionId,
      content: 'Now text, about [[elsewhere]]',
      format: 'markdown',
    })) as unknown as Written
    const current = await query('readPage', { pageId: created.pageId })
    expect(current).toMatchObject({ format: 'markdown', keywords: ['elsewhere'] })

    // Each revision says what it was written in, in the history and when opened.
    const history = (await query('pageHistory', { pageId: created.pageId })) as unknown as {
      entries: { entry: string; revisionId?: string; format?: string }[]
    }
    expect(
      history.entries.filter((entry) => entry.entry === 'revision').map((entry) => [entry.revisionId, entry.format]),
    ).toEqual([
      [created.revisionId, 'svg'],
      [kept.revisionId, 'svg'],
      [text.revisionId, 'markdown'],
    ])
    const past = await query('readPage', { pageId: created.pageId, revisionId: kept.revisionId })
    expect(past).toMatchObject({ format: 'svg', content: drawing(keyword, 'Second') })

    // The page row records the current format, as the revision does: not once it is Markdown again.
    const row = (
      await db.send(
        new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId: created.pageId } }),
      )
    ).Item!
    expect(row).not.toHaveProperty('format')
  })

  it('is refused as svg for an issue, on create and by turning a drawing into one', async () => {
    expect(
      await refusedWith(mutate('writePage', { title: unique('svg issue'), type: 'issue', content: '<svg/>', format: 'svg' })),
    ).toMatch(/^invalid: an issue is written in Markdown/)
    const created = (await mutate('writePage', {
      title: unique('drawing to issue'),
      content: '<svg/>',
      format: 'svg',
    })) as unknown as Written
    expect(
      await refusedWith(
        mutate('writePage', { pageId: created.pageId, expectedRevisionId: created.revisionId, type: 'issue' }),
      ),
    ).toMatch(/^invalid: an issue is written in Markdown/)
    expect(await refusedWith(mutate('writePage', { title: unique('bad'), content: 'x', format: 'html' }))).toMatch(
      /^invalid: format is one of markdown, svg/,
    )
  })

  it('keeps a drawing that does not parse, as written', async () => {
    const broken = '<svg><title>[[kept anyway]]</title><g></svg>'
    const created = (await mutate('writePage', { title: unique('broken'), content: broken, format: 'svg' })) as unknown as Written
    expect(await query('readPage', { pageId: created.pageId })).toMatchObject({
      content: broken,
      format: 'svg',
      keywords: ['kept anyway'],
    })
  })
})

describe.skipIf(!available)('a drawing’s keywords and links', () => {
  it('come from its <title> and <desc> only, and a Markdown link to its title still finds it', async () => {
    const keyword = `topic:${Math.random().toString(36).slice(2, 8)}`
    const caption = `caption:${Math.random().toString(36).slice(2, 8)}`
    const title = unique('Design/Heading')
    const created = (await mutate('writePage', {
      title,
      content: drawing(keyword, `[[${caption}]]`),
      format: 'svg',
    })) as unknown as Written
    expect(created.indexed).toBe(true)
    expect((await query('readPage', { pageId: created.pageId })).keywords).toEqual([keyword])

    const byDesc = (await query('pagesLinking', { keyword })) as unknown as { pages: { pageId: string; snippet?: string }[] }
    expect(byDesc.pages.map((page) => page.pageId)).toEqual([created.pageId])
    // What a listing shows of a drawing is what it says about itself.
    expect(byDesc.pages[0]!.snippet).toBe(`Show heading — [[${keyword}]]`)
    const byCaption = (await query('pagesLinking', { keyword: caption })) as unknown as { pages: unknown[] }
    expect(byCaption.pages).toEqual([])

    // A script that links the drawing by its title, as it would any document.
    const script = (await mutate('writePage', {
      title: unique('Script'),
      content: `The opening uses [[${title}]].`,
    })) as unknown as Written
    const linking = (await query('pagesLinking', { keyword: title })) as unknown as { pages: { pageId: string }[] }
    expect(linking.pages.map((page) => page.pageId)).toEqual([script.pageId])
    expect((await query('readPage', { title })).pageId).toBe(created.pageId)
  })
})
