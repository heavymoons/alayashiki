import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import {
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  normalizeName,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Searching titles over `byKindTitle`, against a real DynamoDB.
 *
 * Every property worth pinning here lives in the index rather than in the
 * resolver, which is why none of it can be checked without one. That the
 * prefix the caller types and the sort key the writers wrote are the same
 * normalisation is a fact about two functions agreeing — and the only proof is
 * a full-width title found by an ASCII prefix. That a `begins_with` does not
 * match the middle of a title is a fact about the key condition. That a deleted
 * object is gone needs no filter expression is a fact about what `deleteObject`
 * removes, and seeding a tombstone by hand would assert the opposite of what
 * production does: the row would keep its `kindTitlePk` and appear.
 *
 * And the merge: two kinds are two partitions, so a page in title order across
 * both is the one thing the resolver really assembles, cursor included.
 */
const suffix = `titles${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

type Page = { items: { objectId: string; kind: string; title: string }[]; cursor?: string }

const search = (args: Record<string, unknown>) =>
  handler({
    typeName: 'Query',
    fieldName: 'searchTitles',
    arguments: args,
    identity,
  }) as unknown as Promise<Page>

const write = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity }) as unknown as Promise<{
    objectId: string
    revisionId: string
  }>

const ids = (page: Page) => page.items.map((item) => item.objectId)

/**
 * A row written the way the handlers write one, without going through them.
 *
 * The same key builders `createObject` uses, and the probe below compares a
 * seeded row against a really created one key by key: a fixture that writes a
 * shape production does not is a test that proves nothing. `updatedAt` is a
 * fixed instant because nothing here orders by time — the subject is the title.
 */
type Seed = {
  objectId: string
  kind: 'note' | 'task' | 'file'
  title: string
}

const AT = '2026-01-01T00:00:00.000Z'

const objectItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  kind: seed.kind,
  title: seed.title,
  normalizedTitle: normalizeName(seed.title),
  currentRevisionId: `${seed.objectId}-initial`,
  snippet: seed.title,
  createdByActorId: member,
  lastEditedByActorId: member,
  tags: [`userId:${member}`],
  createdAt: AT,
  updatedAt: AT,
  wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
  wsUpdatedSk: wsUpdatedSk(AT, seed.objectId),
  kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, seed.kind),
  kindUpdatedSk: kindUpdatedSk(AT, seed.objectId),
  kindTitlePk: kindTitlePk(WORKSPACE_ID, seed.kind),
  __typename: 'Object',
})

const seed = async (seeds: readonly Seed[]) => {
  for (let i = 0; i < seeds.length; i += 25) {
    await db.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName('Object', suffix)]: seeds
            .slice(i, i + 25)
            .map((one) => ({ PutRequest: { Item: objectItem(one) } })),
        },
      }),
    )
  }
}

// --- Fixture: the same title written three ways -----------------------------

/**
 * A full-width title beside an ASCII one, and a prefix typed either way.
 *
 * `normalizeName` is NFKC, trim and case-fold, and it is what wrote the sort
 * key. A prefix that skipped any part of it reads a partition position that
 * does not exist, and the answer is an empty page that looks like an answer.
 */
const normalised: Seed[] = [
  { objectId: 'nrm-wide', kind: 'note', title: 'ＮＲＭ ＷＩＤＥ' },
  { objectId: 'nrm-caps', kind: 'note', title: 'NRM Caps' },
  { objectId: 'nrm-kata', kind: 'task', title: 'ＮＲＭ ｶﾅ' },
]

// --- Fixture: a word in the middle of a title -------------------------------

const middles: Seed[] = [{ objectId: 'mid-one', kind: 'note', title: 'mid alpha beta' }]

// --- Fixture: notes and tasks that interleave by title ----------------------

/**
 * Two kinds whose titles alternate.
 *
 * `kindTitlePk` is per kind, so this is two partitions read as one list. A
 * resolver that concatenated them would answer in a plausible-looking order
 * with every note before every task, and nothing about the rows would say so.
 */
const interleaved: Seed[] = [
  { objectId: 'ord-a', kind: 'task', title: 'ord a' },
  { objectId: 'ord-b', kind: 'note', title: 'ord b' },
  { objectId: 'ord-c', kind: 'note', title: 'ord c' },
  { objectId: 'ord-d', kind: 'task', title: 'ord d' },
]

// --- Fixture: one title, three objects --------------------------------------

/**
 * Two notes and a task that are all called the same thing.
 *
 * The index's sort key is the title alone, so these three share it — and
 * `anchorMerge` reads two heads with one key as one object under two anchors,
 * consumes both and returns one. `titleMergeKey` is what stops the task and one
 * of the notes being treated as each other, and this is the fixture that fails
 * if it ever is.
 */
const duplicates: Seed[] = [
  { objectId: 'dup-note-1', kind: 'note', title: 'dup same' },
  { objectId: 'dup-note-2', kind: 'note', title: 'dup same' },
  { objectId: 'dup-task-1', kind: 'task', title: 'dup same' },
]

// --- Fixture: a file, which the default does not reach ----------------------

/** Seeded as an object row only: nothing here hydrates a file's facet. */
const files: Seed[] = [{ objectId: 'kin-file', kind: 'file', title: 'kin notes.md' }]

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. `db` above talks to the real one, so the fixtures are
  // never counted as the handler's reads.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Member', suffix)]: [
          {
            PutRequest: {
              Item: {
                workspaceId: WORKSPACE_ID,
                memberId: member,
                role: 'admin',
                status: 'active',
                createdAt: AT,
                updatedAt: AT,
              },
            },
          },
        ],
        [tableName('Workspace', suffix)]: [
          {
            PutRequest: {
              Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
            },
          },
        ],
      },
    }),
  )

  await seed([...normalised, ...middles, ...interleaved, ...duplicates, ...files])
}, 300_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('the fixtures are the shape the handlers write', () => {
  it('seeds an object row with the keys a real write puts on one', async () => {
    // If `createObject` grows a key and these do not, every assertion below is
    // made against a shape production does not have — and it would pass.
    const created = await write('createObject', {
      kind: 'note',
      title: 'shape probe',
      content: 'x',
      tags: ['repo:shape'],
    })
    const real = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConsistentRead: true,
      }),
    )
    const seeded = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'nrm-caps' },
        ConsistentRead: true,
      }),
    )
    expect(Object.keys(seeded.Item ?? {}).sort()).toEqual(Object.keys(real.Item ?? {}).sort())
  })
})

describe.skipIf(!available)('the prefix and the index agree on what a title is', () => {
  it('finds a full-width, upper-case title from an ASCII prefix', async () => {
    const page = await search({ prefix: 'nrm', limit: 10 })
    expect(ids(page).sort()).toEqual(['nrm-caps', 'nrm-kata', 'nrm-wide'])
  })

  it('finds an ASCII title from a full-width prefix', async () => {
    // The caller's end of the same normalisation: NFKC folds `ＮＲＭ` to `NRM`
    // before the case fold, so this is the same question as the one above.
    const page = await search({ prefix: 'ＮＲＭ', limit: 10 })
    expect(ids(page).sort()).toEqual(['nrm-caps', 'nrm-kata', 'nrm-wide'])
  })

  it('narrows as more of the title is typed', async () => {
    const page = await search({ prefix: 'NRM C', limit: 10 })
    expect(ids(page)).toEqual(['nrm-caps'])
  })

  it('ignores the space a prefix is typed with on either end', async () => {
    const page = await search({ prefix: '  nrm ', limit: 10 })
    // `normalizeName` trims, and so does every title in the index: a search
    // narrowed by a trailing space would be narrowed by something no stored
    // title can carry.
    expect(ids(page).sort()).toEqual(['nrm-caps', 'nrm-kata', 'nrm-wide'])
  })
})

describe.skipIf(!available)('what a prefix of a title does not reach', () => {
  it('matches the start of a title and not the middle of one', async () => {
    expect(ids(await search({ prefix: 'mid', limit: 10 }))).toContain('mid-one')
    // The sort key is the whole normalised title, so `begins_with` is all the
    // index can be asked. This is the limit the tool description and the screen
    // both have to state, and it is stated here as a fact rather than as a
    // wish.
    expect(ids(await search({ prefix: 'alpha', limit: 10 }))).not.toContain('mid-one')
    expect(ids(await search({ prefix: 'beta', limit: 10 }))).not.toContain('mid-one')
  })

  it('refuses a prefix of nothing rather than reading every title there is', async () => {
    // Without the sort-key condition this is `kindTitlePk = :pk`: every note and
    // every task, a page at a time until the budget stops it, for a caller who
    // pressed return on an empty box.
    await expect(search({ prefix: '', limit: 10 })).rejects.toThrow(/needs something to match/)
    await expect(search({ prefix: '   ', limit: 10 })).rejects.toThrow(/needs something to match/)
    await expect(search({ limit: 10 })).rejects.toThrow(/needs something to match/)
  })

  it('does not reach a file unless a file was asked for', async () => {
    expect(ids(await search({ prefix: 'kin', limit: 10 }))).toEqual([])
    expect(ids(await search({ prefix: 'kin', kinds: ['file'], limit: 10 }))).toEqual(['kin-file'])
  })
})

describe.skipIf(!available)('two kinds read as one list', () => {
  it('answers notes and tasks in one page, in title order', async () => {
    const page = await search({ prefix: 'ord', limit: 10 })
    // Interleaved, which is what says the two partitions were merged rather
    // than concatenated.
    expect(ids(page)).toEqual(['ord-a', 'ord-b', 'ord-c', 'ord-d'])
    expect(page.items.map((item) => item.kind)).toEqual(['task', 'note', 'note', 'task'])
  })

  it('resumes from its cursor with no gap and no repeat', async () => {
    const first = await search({ prefix: 'ord', limit: 2 })
    expect(ids(first)).toEqual(['ord-a', 'ord-b'])
    expect(first.cursor).toBeTruthy()

    const second = await search({ prefix: 'ord', limit: 2, cursor: first.cursor })
    expect(ids(second)).toEqual(['ord-c', 'ord-d'])
    // A page that fills still carries a cursor, even when it ended on the last
    // row: the end of a list is an empty page without one, and nothing else.
    expect(second.cursor).toBeTruthy()

    const third = await search({ prefix: 'ord', limit: 2, cursor: second.cursor })
    expect(ids(third)).toEqual([])
    expect(third.cursor).toBeUndefined()

    expect([...ids(first), ...ids(second)]).toEqual(['ord-a', 'ord-b', 'ord-c', 'ord-d'])
  })

  it('answers with every object sharing one title', async () => {
    const page = await search({ prefix: 'dup', limit: 10 })
    expect(ids(page).sort()).toEqual(['dup-note-1', 'dup-note-2', 'dup-task-1'])
  })

  it('pages through objects sharing one title without losing any', async () => {
    // The hazard is the cursor rather than the page: three rows at one sort key
    // across two partitions, resumed in the middle.
    const first = await search({ prefix: 'dup', limit: 2 })
    const second = await search({ prefix: 'dup', limit: 2, cursor: first.cursor })
    expect([...ids(first), ...ids(second)].sort()).toEqual([
      'dup-note-1',
      'dup-note-2',
      'dup-task-1',
    ])
  })
})

describe.skipIf(!available)('what a deletion leaves behind', () => {
  it('stops answering with an object that was deleted', async () => {
    const created = await write('createObject', {
      kind: 'note',
      title: 'del gone',
      content: 'x',
      tags: ['repo:del'],
    })
    // Found first, so that the assertion below is about the deletion rather
    // than about a title that never matched.
    expect(ids(await search({ prefix: 'del gone', limit: 10 }))).toEqual([created.objectId])

    await write('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    // No filter expression answers this: `deleteObject` removes `kindTitlePk`,
    // so the tombstone is not skipped by the query — it is not in front of it.
    // Seeding a `deletedAt` by hand would keep the key and prove the opposite.
    expect(ids(await search({ prefix: 'del gone', limit: 10 }))).toEqual([])
  })
})
