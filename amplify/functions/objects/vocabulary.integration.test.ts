import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Tidying the vocabulary, against a real DynamoDB.
 *
 * The parts worth checking here are the ones a unit test cannot reach: whether
 * a pair count actually follows the objects that carry it, whether a rewrite
 * stops where it says it stops, and whether an object it will not touch is
 * reported rather than passed over. Every one of these was a review finding —
 * each looked right in the code and was wrong in the database.
 */
const suffix = `vocab${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'
const identity = { sub: member }

const call = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName, fieldName, arguments: args, identity })

const create = (title: string, tags: string[]) =>
  call('Mutation', 'createObject', { kind: 'note', title, content: 'body', tags })

const pairCount = async (a: string, b: string): Promise<number> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagPair', suffix),
      Key: { workspaceId: WORKSPACE_ID, pair: [a, b].sort().join('|') },
    }),
  )
  return Number(Item?.count ?? 0)
}

const tagsOf = async (objectId: string): Promise<string[]> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
    }),
  )
  return ((Item?.tags ?? []) as string[]).slice().sort()
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
  // The tree needs somewhere to hang from: the root's own row and the facet
  // that counts its children. Without the facet a create passes the parent
  // check and then fails the counter, forever.
  await db.send(
    new PutCommand({
      TableName: tableName('Object', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: 'root',
        kind: 'directory',
        title: 'root',
        currentRevisionId: 'root-initial',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: { workspaceId: WORKSPACE_ID, objectId: 'root', normalizedName: 'root', childCount: 0 },
    }),
  )
}, 60_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('a pair counts objects, not occasions', () => {
  it('does not rise again when a third topic joins', async () => {
    const created = await create('two topics', ['topic:cursor', 'topic:pagination'])
    expect(await pairCount('topic:cursor', 'topic:pagination')).toBe(1)

    // The bug this replaced: any topic being added re-counted every existing
    // pair, so a pair rose with edits while tag counts counted objects — and
    // redundancy divides one by the other.
    await call('Mutation', 'updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      tags: ['topic:cursor', 'topic:pagination', 'topic:dynamodb'],
    })
    expect(await pairCount('topic:cursor', 'topic:pagination')).toBe(1)
    expect(await pairCount('topic:cursor', 'topic:dynamodb')).toBe(1)
  })

  it('falls when a write breaks the pair', async () => {
    const created = await create('breaking up', ['topic:alpha', 'topic:beta'])
    expect(await pairCount('topic:alpha', 'topic:beta')).toBe(1)

    await call('Mutation', 'updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      tags: ['topic:alpha'],
    })
    expect(await pairCount('topic:alpha', 'topic:beta')).toBe(0)
  })

  it('falls when the object goes', async () => {
    const created = await create('doomed', ['topic:gamma', 'topic:delta'])
    expect(await pairCount('topic:gamma', 'topic:delta')).toBe(1)

    await call('Mutation', 'deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })
    expect(await pairCount('topic:gamma', 'topic:delta')).toBe(0)
  })

  it('ignores tags that only say where a record is filed', async () => {
    await create('filed', ['project:x', 'repo:github.com/a/b', 'topic:solo'])
    expect(await pairCount('project:x', 'repo:github.com/a/b')).toBe(0)
    expect(await pairCount('project:x', 'topic:solo')).toBe(0)
  })
})

describe.skipIf(!available)('retag rewrites what it says it rewrites', () => {
  it('renames the tag on every object carrying it', async () => {
    const first = await create('one', ['topic:ddb'])
    const second = await create('two', ['topic:ddb'])

    const result = await call('Mutation', 'retag', { from: 'topic:ddb', to: 'topic:dynamodb' })
    expect(result.changed).toBe(2)
    expect(result.more).toBe(false)

    expect(await tagsOf(String(first.objectId))).toContain('topic:dynamodb')
    expect(await tagsOf(String(second.objectId))).not.toContain('topic:ddb')
  })

  it('removes the tag when nothing is given to replace it', async () => {
    const only = await create('too general', ['topic:技術', 'topic:kept'])

    await call('Mutation', 'retag', { from: 'topic:技術' })
    const after = await tagsOf(String(only.objectId))
    expect(after).not.toContain('topic:技術')
    expect(after).toContain('topic:kept')
  })

  it('leaves a revision behind, because tidying is work', async () => {
    const created = await create('audited', ['topic:before'])
    await call('Mutation', 'retag', { from: 'topic:before', to: 'topic:after' })

    const history = await call('Query', 'listRevisions', { objectId: created.objectId })
    expect((history.items as unknown[]).length).toBeGreaterThan(1)
  })

  it('reports a file rather than passing over it', async () => {
    // Files and directories carry tags too. Their writes need the parent checks
    // and tree version this path does not perform, so saying so beats leaving
    // the tag behind on part of the workspace with nothing said.
    const node = await call('Mutation', 'createNode', {
      kind: 'file',
      parentObjectId: 'root',
      title: 'notes.txt',
      tags: ['topic:filed'],
    })

    const result = await call('Mutation', 'retag', { from: 'topic:filed', to: 'topic:elsewhere' })
    expect(result.changed).toBe(0)
    expect((result.skipped as string[]).join(' ')).toContain(String(node.objectId))
    expect((result.skipped as string[]).join(' ')).toContain('file')
  })

  it('refuses the namespaces the transaction maintains', async () => {
    await expect(
      call('Mutation', 'retag', { from: `userId:${member}`, to: 'userId:someone-else' }),
    ).rejects.toThrow(/maintained by the transaction/)
  })

  it('changes only the objects it was given', async () => {
    const chosen = await create('chosen', ['topic:split'])
    const other = await create('other', ['topic:split'])

    const result = await call('Mutation', 'retag', {
      from: 'topic:split',
      to: 'topic:one-half',
      objectIds: [chosen.objectId],
    })
    expect(result.changed).toBe(1)
    expect(await tagsOf(String(chosen.objectId))).toContain('topic:one-half')
    expect(await tagsOf(String(other.objectId))).toContain('topic:split')
  })
})

describe.skipIf(!available)('reviewVocabulary measures against what is there', () => {
  it('counts live objects, not tombstones', async () => {
    // The change feed keeps tombstones on purpose, so counting there put
    // deleted objects in the denominator while tag counts, which fall on
    // deletion, counted only live ones.
    const doomed = await create('will go', ['topic:ephemeral'])
    const before = await call('Query', 'reviewVocabulary', {})

    await call('Mutation', 'deleteObject', {
      objectId: doomed.objectId,
      expectedRevisionId: doomed.revisionId,
    })
    const after = await call('Query', 'reviewVocabulary', {})

    expect(Number(after.totalObjects)).toBe(Number(before.totalObjects) - 1)
    expect(after.complete).toBe(true)
  })

  it('says nothing about namespaces nothing can act on', async () => {
    const review = await call('Query', 'reviewVocabulary', {})
    const named = (review.signals as { tags: string[] }[]).flatMap((signal) => signal.tags)
    expect(named.some((tag) => tag.startsWith('userId:'))).toBe(false)
  })
})
