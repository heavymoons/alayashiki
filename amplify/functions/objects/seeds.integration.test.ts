import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { SEED_SEQUENCE, WORKSPACE_ID } from '../../shared/constants'
import { SEED_PAGES } from '../../shared/seeds'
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
  for (const suffix of [resumed, userFirst, earlier, fresh]) {
    await createTables(localClient(), suffix)
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: { workspaceId: WORKSPACE_ID, memberId: member, role: 'member', status: 'active', createdAt: 'now', updatedAt: 'now' },
      }),
    )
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
  for (const suffix of [resumed, userFirst, earlier, fresh]) await dropTables(localClient(), suffix)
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
    const linking = (await call('Query', 'pagesLinking', { keyword: '目次の育て方' })) as { pages: { pageId: string }[] }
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
    await expect(call('Query', 'readPage', { title: '目次の育て方' })).rejects.toThrow(/^notFound:/)
  })
})
