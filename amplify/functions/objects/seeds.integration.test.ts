import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { SEED_SEQUENCE, WORKSPACE_ID } from '../../shared/constants'
import { SEED_PAGES, SEED_SETS } from '../../shared/seeds'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Seeding, through `seedPages`, as #123 §4 and §8-2 describe it.
 *
 * Each case needs a workspace nobody has seeded, so each has its own tables,
 * and the handler is pointed at them by the environment it reads its table
 * names from on every call. The failure is injected at the wire, through a
 * proxy in front of DynamoDB Local: after `Home`'s transaction, every create is
 * refused, which is the seeding stopping right there.
 */
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const stamp = Date.now()
const resumed = `sdr${stamp}`
const userFirst = `sdu${stamp}`
const earlier = `sde${stamp}`
const fresh = `sdf${stamp}`
const japanese = `sdj${stamp}`
const kept = `sdk${stamp}`
const legacyHome = `sdlh${stamp}`
const legacyMore = `sdlm${stamp}`
const mixed = `sdx${stamp}`
const contradicted = `sdc${stamp}`
const unknown = `sdu2${stamp}`
const rowless = `sdn${stamp}`
const strong = `sds${stamp}`
const genericTitle = `sdg${stamp}`
const all = [resumed, userFirst, earlier, fresh, japanese, kept, legacyHome, legacyMore, mixed, contradicted, unknown, rowless, strong, genericTitle]
/** The language the seeding member saved, per workspace; absent means they saved none. */
const savedLocale: Record<string, string> = { [japanese]: 'ja', [kept]: 'ja', [strong]: 'ja', [genericTitle]: 'ja' }
/** Every bootstrapped deployment has a `Workspace` row; this one is made without, to see seeding refuse. */
const withWorkspaceRow = all.filter((suffix) => suffix !== rowless)

type Answer = Record<string, unknown>
type Handler = (event: unknown) => Promise<Answer>
let handler: Handler
let proxy: DdbProxy

const member = 'member-seeds'
const titles = SEED_PAGES.map((page) => page.title)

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

type Seeded = { complete: boolean; created: string[]; present: string[]; failed: { title?: string; reason: string }[] }
const seed = async () => (await call('Mutation', 'seedPages', {})) as unknown as Seeded

const marker = async (suffix: string) =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('Sequence', suffix),
        Key: { workspaceId: WORKSPACE_ID, name: SEED_SEQUENCE },
      }),
    )
  ).Item

const use = (suffix: string) => {
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
}

beforeAll(async () => {
  if (!available) return
  for (const suffix of all) {
    await createTables(localClient(), suffix)
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId: member,
          role: 'member',
          status: 'active',
          createdAt: 'now',
          updatedAt: 'now',
          ...(savedLocale[suffix] ? { locale: savedLocale[suffix] } : {}),
        },
      }),
    )
    if (withWorkspaceRow.includes(suffix)) {
      await db.send(
        new PutCommand({
          TableName: tableName('Workspace', suffix),
          Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
        }),
      )
    }
  }
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  use(resumed)
  ;({ handler } = (await import('./handler')) as never)
}, 240_000)

afterEach(() => {
  if (proxy) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  for (const suffix of all) await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('seeding the pages a workspace starts with', () => {
  it('finishes from where it stopped, writes that it finished, and then never brings a page back', async () => {
    use(resumed)
    // A create is the transaction that takes a `PageName` row. After the first
    // one — `Home` — refuse every other: the seeding stops right there.
    let creates = 0
    proxy.onRequest = (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('PageName', resumed))) return
      creates += 1
      if (creates === 1) return
      return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
    }

    const stopped = await seed()
    expect(stopped).toMatchObject({ complete: false, created: ['Home'], present: [] })
    expect(stopped.failed.map((failure) => failure.title)).toEqual(titles.slice(1))
    expect(await marker(resumed)).toBeUndefined()

    proxy.onRequest = undefined
    const finished = await seed()
    expect(finished).toMatchObject({ complete: true, created: titles.slice(1), present: ['Home'], failed: [] })
    expect(await marker(resumed)).toMatchObject({ completedAt: expect.any(String) })
    for (const [index, title] of titles.entries()) {
      expect(await call('Query', 'readPage', { title })).toMatchObject({ title, content: SEED_PAGES[index]!.content })
    }

    // Deleted after seeding finished: that was somebody's decision, and it stands.
    const doomed = await call('Query', 'readPage', { title: 'Template:issue' })
    await call('Mutation', 'deletePage', { title: 'Template:issue', expectedRevisionId: doomed.currentRevisionId })
    const after = await seed()
    expect(after).toMatchObject({ complete: true, created: [], failed: [] })
    await expect(call('Query', 'readPage', { title: 'Template:issue' })).rejects.toThrow(/^notFound:/)
  })

  it('leaves a Home somebody wrote first exactly as they wrote it', async () => {
    use(userFirst)
    const theirs = (await call('Mutation', 'writePage', { title: 'home', content: 'our own home page' })) as {
      revisionId: string
    }

    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: true, created: titles.slice(1), present: ['Home'], failed: [] })
    expect(await call('Query', 'readPage', { title: 'Home' })).toMatchObject({
      title: 'home',
      content: 'our own home page',
      currentRevisionId: theirs.revisionId,
    })
  })

  it('does not mistake a generic title for language evidence or overwrite it', async () => {
    use(genericTitle)
    const theirs = await call('Mutation', 'writePage', { title: 'Projects', content: 'existing project notes' })
    const result = await seed()
    expect(result.complete).toBe(true)
    expect(result.created).toContain('プロジェクト')
    expect(result.created).toContain('メモ')
    expect(await call('Query', 'readPage', { title: 'Projects' })).toMatchObject({
      content: 'existing project notes', currentRevisionId: theirs.revisionId,
    })
  })

  /**
   * Home as a table of contents (#169): every page it lists is there, and the
   * guide to growing it can be found from Home the way an agent finds anything,
   * by the pages linking its title.
   */
  it('gives a new workspace a contents page whose every entry is a page that exists', async () => {
    use(fresh)
    expect(await seed()).toMatchObject({ complete: true, created: titles, failed: [] })
    const home = (await call('Query', 'readPage', { title: 'Home' })) as { pageId: string; keywords: string[] }
    for (const keyword of home.keywords) {
      expect(await call('Query', 'readPage', { title: keyword }), keyword).toMatchObject({ type: 'document' })
    }
    const linking = (await call('Query', 'pagesLinking', { keyword: titles[5]! })) as { pages: { pageId: string }[] }
    expect(linking.pages.map((page) => page.pageId)).toContain(home.pageId)
  })

  /**
   * A workspace that finished seeding before the guide existed gets nothing
   * new, and its Home is not touched: seeding never writes over a workspace's
   * own pages, and adopting the guide is that workspace's decision (#169).
   */
  it('adds nothing to a workspace that finished seeding before, and leaves its Home as it was', async () => {
    use(earlier)
    const theirs = (await call('Mutation', 'writePage', { title: 'Home', content: 'the home from an earlier seeding' })) as {
      revisionId: string
    }
    await db.send(
      new PutCommand({
        TableName: tableName('Sequence', earlier),
        Item: { workspaceId: WORKSPACE_ID, name: SEED_SEQUENCE, completedAt: '2026-11-10T00:00:00.000Z' },
      }),
    )

    expect(await seed()).toMatchObject({ complete: true, created: [], failed: [] })
    expect(await call('Query', 'readPage', { title: 'Home' })).toMatchObject({
      content: 'the home from an earlier seeding',
      currentRevisionId: theirs.revisionId,
    })
    await expect(call('Query', 'readPage', { title: titles[5]! })).rejects.toThrow(/^notFound:/)
    // Not asked which language it is in, either: the row is read and nothing written.
    expect(await workspaceRow(earlier)).not.toHaveProperty('seedLocale')
  })
})

const workspaceRow = async (suffix: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('Workspace', suffix), Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }),
    )
  ).Item

/**
 * Which language a workspace's seeds are in (#174): the one the seeding member
 * saved, English when they saved none, decided before the first page and kept
 * on the `Workspace` row so every later call — a retry, another member — seeds
 * from the same set.
 */
describe.skipIf(!available)('the language a workspace is seeded in', () => {
  it('is English when the seeding member saved no language', async () => {
    use(fresh)
    // Seeded by the case above; English is what it got.
    expect(SEED_PAGES).toBe(SEED_SETS.en)
    expect(await call('Query', 'readPage', { title: 'Rules' })).toMatchObject({ content: SEED_SETS.en[1]!.content })
    await expect(call('Query', 'readPage', { title: '規約' })).rejects.toThrow(/^notFound:/)
  })

  it('is the language the seeding member saved, and is kept on the Workspace row', async () => {
    use(japanese)
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: true, created: SEED_SETS.ja.map((page) => page.title), failed: [] })
    for (const page of SEED_SETS.ja) {
      expect(await call('Query', 'readPage', { title: page.title })).toMatchObject({ content: page.content })
    }
    await expect(call('Query', 'readPage', { title: 'Rules' })).rejects.toThrow(/^notFound:/)
    expect(await workspaceRow(japanese)).toMatchObject({ seedLocale: 'ja' })
  })

  it('stays the one it began in when seeding stops and another language carries it on', async () => {
    use(kept)
    // Seeding began in English and stopped after Home; the member who connects
    // next saved Japanese. The rest must come from the English set, not the
    // Japanese one beside an English Home.
    await db.send(
      new PutCommand({
        TableName: tableName('Workspace', kept),
        Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now', seedLocale: 'en' },
      }),
    )
    let creates = 0
    proxy.onRequest = (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('PageName', kept))) return
      creates += 1
      if (creates === 1) return
      return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
    }
    expect(await seed()).toMatchObject({ complete: false, created: ['Home'] })
    proxy.onRequest = undefined

    const finished = await seed()
    expect(finished).toMatchObject({
      complete: true,
      created: SEED_SETS.en.slice(1).map((page) => page.title),
      present: ['Home'],
      failed: [],
    })
    expect(await call('Query', 'readPage', { title: 'Home' })).toMatchObject({ content: SEED_SETS.en[0]!.content })
    for (const page of SEED_SETS.ja.slice(1)) {
      if (SEED_SETS.en.some((en) => en.title === page.title)) continue
      await expect(call('Query', 'readPage', { title: page.title })).rejects.toThrow(/^notFound:/)
    }
    expect(await workspaceRow(kept)).toMatchObject({ seedLocale: 'en' })
  })
})

/**
 * A workspace whose seeding stopped before its language was kept (#174
 * review): every seeding before #174 was Japanese, and an archive from before
 * it carries no `seedLocale`. What is already there decides, so the rest
 * comes from the set `Home` leads to; and where nothing can be decided
 * without a guess, no page is made.
 */
describe.skipIf(!available)('a seeding that stopped before its language was kept', () => {
  type Opened = { title: string; content: string }
  /** A Japanese `Home` from an earlier version: not today's body, but linking the Japanese pages. */
  const OLD_JAPANESE_HOME = 'ここは wiki です。\n\n- [[規約]]\n- [[サーバが決めていること]]\n- [[Template:issue]]\n- [[Template:主題]]\n'
  const homeOnly = async (suffix: string, content: string) => {
    use(suffix)
    await call('Mutation', 'writePage', { title: 'Home', content })
  }

  it('finishes in Japanese from a Japanese Home alone, whatever the member saved, and keeps it', async () => {
    await homeOnly(legacyHome, OLD_JAPANESE_HOME)
    const seeded = await seed()
    expect(seeded).toMatchObject({
      complete: true,
      locale: 'ja',
      created: SEED_SETS.ja.slice(1).map((page) => page.title),
      present: ['Home'],
      failed: [],
    })
    expect(await workspaceRow(legacyHome)).toMatchObject({ seedLocale: 'ja' })
    // Every link the old Home makes now leads to a page.
    for (const title of ['規約', 'サーバが決めていること', 'Template:issue', 'Template:主題']) {
      expect(((await call('Query', 'readPage', { title })) as unknown as Opened).title).toBe(title)
    }
    await expect(call('Query', 'readPage', { title: 'Rules' })).rejects.toThrow(/^notFound:/)
  })

  it('finishes in Japanese when Japanese pages beside Home are there too', async () => {
    use(legacyMore)
    await call('Mutation', 'writePage', { title: 'Home', content: SEED_SETS.ja[0]!.content })
    await call('Mutation', 'writePage', { title: '規約', content: SEED_SETS.ja[1]!.content })
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: true, locale: 'ja', present: ['Home', '規約'], failed: [] })
    expect(seeded.created).toEqual(SEED_SETS.ja.slice(2).map((page) => page.title))
  })

  it('makes nothing, and keeps nothing, when the pages there belong to both sets', async () => {
    await homeOnly(mixed, OLD_JAPANESE_HOME)
    await call('Mutation', 'writePage', { title: 'Rules', content: 'our rules' })
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: false, created: [] })
    expect(seeded.failed).toHaveLength(1)
    expect(seeded.failed[0]!.reason).toMatch(/^no seed language: .*en and ja/)
    expect(await workspaceRow(mixed)).not.toHaveProperty('seedLocale')
    expect(await marker(mixed)).toBeUndefined()
    // And again: it does not give up and guess on a later call.
    expect(await seed()).toMatchObject({ complete: false, created: [] })
  })

  it('makes nothing when the kept language disagrees with the pages there', async () => {
    use(contradicted)
    await db.send(
      new PutCommand({
        TableName: tableName('Workspace', contradicted),
        Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now', seedLocale: 'en' },
      }),
    )
    await call('Mutation', 'writePage', { title: '規約', content: SEED_SETS.ja[1]!.content })
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: false, created: [] })
    expect(seeded.failed[0]!.reason).toMatch(/seedLocale is en, but the pages already here are ja/)
  })

  it('makes nothing when the kept language is one no set is written in', async () => {
    use(unknown)
    await db.send(
      new PutCommand({
        TableName: tableName('Workspace', unknown),
        Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now', seedLocale: 'fr' },
      }),
    )
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: false, created: [] })
    expect(seeded.failed[0]!.reason).toMatch(/seedLocale is "fr"/)
    await expect(call('Query', 'readPage', { title: 'Home' })).rejects.toThrow(/^notFound:/)
  })

  it('makes nothing when there is no Workspace row to keep the language on', async () => {
    use(rowless)
    const seeded = await seed()
    expect(seeded).toMatchObject({ complete: false, created: [] })
    expect(seeded.failed[0]!.reason).toMatch(/no Workspace row/)
    await expect(call('Query', 'readPage', { title: 'Home' })).rejects.toThrow(/^notFound:/)
    expect(await workspaceRow(rowless)).toBeUndefined()
  })

  it('reads the language the member saved strongly, so one saved just before the first connection counts', async () => {
    use(strong)
    const reads: Record<string, unknown>[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'GetItem' && event.body?.TableName === tableName('Member', strong)) reads.push(event.body)
      return undefined
    }
    expect(await seed()).toMatchObject({ complete: true, locale: 'ja', failed: [] })
    proxy.onRequest = undefined
    expect(reads.filter((body) => (body.ProjectionExpression as string | undefined)?.includes('#locale'))).toEqual([
      expect.objectContaining({ ConsistentRead: true }),
    ])
  })
})
