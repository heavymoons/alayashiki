import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The write transactions, against a real DynamoDB.
 *
 * What is tested here is what conditions do, which is the part that cannot be
 * checked by reading the code: whether a compare-and-swap actually refuses a
 * stale write, whether a child counter keeps a non-empty directory alive, and
 * whether the rows that must move together move together.
 */
const suffix = `obj${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  // The rows every operation resolves before it does anything: an active
  // member, and the workspace whose tree version serialises structural change.
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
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
})

describe.skipIf(!available)('writing an object', () => {
  it('refuses a second write against the revision the first replaced', async () => {
    const created = await call('createObject', { kind: 'note', title: 'first', content: 'one' })
    const stale = String(created.revisionId)

    await call('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: stale,
      content: 'two',
    })

    // The second caller read the same revision and is now behind. A lost update
    // here would be silent, which is why this is a condition and not a check.
    await expect(
      call('updateObject', {
        objectId: created.objectId,
        expectedRevisionId: stale,
        content: 'three',
      }),
    ).rejects.toThrow(/conflict/)
  })

  it('moves every tag row when the object moves', async () => {
    const created = await call('createObject', {
      kind: 'note',
      title: 'tagged',
      content: 'x',
      tags: ['project:alpha'],
    })
    const key = workspaceObjectId(WORKSPACE_ID, String(created.objectId))

    const before = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': key },
      }),
    )
    const firstSk = before.Items?.find((i) => i.tag === 'project:alpha')?.tagSk

    await call('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      content: 'y',
    })

    const after = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': key },
      }),
    )
    // `byTag` orders by this key. A surviving row left behind would page the
    // object into the position it held a week ago.
    expect(after.Items?.find((i) => i.tag === 'project:alpha')?.tagSk).not.toBe(firstSk)
  })

  it('takes a deleted object out of the listings but leaves it in the feed', async () => {
    const created = await call('createObject', { kind: 'note', title: 'doomed', content: 'x' })
    await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
      }),
    )
    expect(Item?.deletedAt).toBeTruthy()
    // Gone from the kind listing because that index's keys are gone — no filter
    // expression anywhere in the read path.
    expect(Item?.kindUpdatedPk).toBeUndefined()
    // Still in the change feed: a feed that omitted deletions would force every
    // agent to reconcile against a full listing to notice one.
    expect(Item?.wsUpdatedPk).toBeTruthy()
    // The tombstone is a revision, and the object points at it.
    expect(Item?.currentRevisionId).not.toBe(created.revisionId)
  })
})

describe.skipIf(!available)('a file whose bytes are still coming', () => {
  it('carries no key that would show it to anybody', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'awaiting',
    })
    const pending = await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'coming.bin',
      tags: ['topic:pending-probe'],
      unlisted: true,
    })

    const { Item: object } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: pending.objectId },
        ConsistentRead: true,
      }),
    )
    // The change feed among them. An empty record announced there is a file a
    // reader can see, ask for, and not open — for as long as it takes a sweep
    // to bury it.
    expect(object?.wsUpdatedPk).toBeUndefined()
    expect(object?.wsUpdatedSk).toBeUndefined()
    expect(object?.kindUpdatedPk).toBeUndefined()
    expect(object?.kindTitlePk).toBeUndefined()
    expect(object?.pendingUntil).toBeTruthy()

    // And its first revision is not somebody's recent work either: `orient`
    // reaches objects through `byActor` on revisions, so a row kept out of
    // every object index would arrive there by that route instead.
    const { Item: revision } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: `${WORKSPACE_ID}#${pending.objectId}`,
          revisionId: pending.revisionId,
        },
        ConsistentRead: true,
      }),
    )
    expect(revision?.createdByActorId).toBeTruthy()
    expect(revision?.actorPk).toBeUndefined()
    expect(revision?.actorSk).toBeUndefined()
  })

  it('is not what a tag knows about', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'awaiting-tagged',
    })
    await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'tagged.bin',
      // A `type:` tag as well, so this file is refused for being a file rather
      // than for looking like nothing in particular.
      tags: ['repo:pending-probe', 'type:research'],
      unlisted: true,
    })
    // A note under the same anchor, so an empty answer cannot be an anchor
    // nothing was written against.
    const note = await call('createObject', {
      kind: 'note',
      title: 'what is known here',
      content: 'x',
      tags: ['repo:pending-probe', 'type:research'],
    })

    // The tag rows are written with the node, so `byTag` is the one index a
    // pending file is still in — and `find_context` now answers about files,
    // so the kind is no longer what keeps this one out of the answer. Asked for
    // by kind, `pendingUntil` is the only thing left that can exclude it.
    const files = (await call('findContext', {
      anchors: ['repo:pending-probe'],
      kinds: ['file'],
    })) as { items?: { objectId: string; kind: string }[] }
    expect(files.items ?? []).toEqual([])

    // The same anchor, answering. Without this the page above could be an
    // anchor nothing was ever written against.
    const both = (await call('findContext', {
      anchors: ['repo:pending-probe'],
      kinds: ['note', 'file'],
    })) as { items?: { objectId: string; kind: string }[] }
    expect((both.items ?? []).map((item) => item.objectId)).toEqual([note.objectId])
  })
})

describe.skipIf(!available)('the tree', () => {
  it('keeps a directory alive while anything is inside it', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'holder',
    })
    const file = await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'inside.txt',
      content: 'x',
    })

    const { Item: counted } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(counted?.childCount).toBe(1)

    // `byParentName` is a GSI and cannot be read consistently, so a query
    // returning nothing would not prove the directory is empty. The counter,
    // maintained in these same transactions, does.
    await expect(
      call('deleteNode', { objectId: dir.objectId, expectedRevisionId: dir.revisionId }),
    ).rejects.toThrow(/not empty|changed/)

    await call('deleteNode', { objectId: file.objectId, expectedRevisionId: file.revisionId })

    const { Item: afterRemoval } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(afterRemoval?.childCount).toBe(0)
  })

  it('refuses to move a directory inside its own descendant', async () => {
    const outer = await call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'outer' })
    const inner = await call('createNode', {
      kind: 'directory',
      parentObjectId: outer.objectId,
      title: 'inner',
    })

    await expect(
      call('moveNode', {
        objectId: outer.objectId,
        expectedRevisionId: outer.revisionId,
        newParentObjectId: inner.objectId,
      }),
    ).rejects.toThrow(/inside itself/)
  })

  it('advances the tree version on every structural change', async () => {
    const before = await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
      }),
    )
    await call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'counted' })
    const after = await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
      }),
    )
    // Two moves that each read the old tree would both pass an ancestor walk.
    // Committing against the version that walk saw is what closes that window.
    expect(Number(after.Item?.treeVersion)).toBe(Number(before.Item?.treeVersion) + 1)
  })

  it('refuses to touch the root', async () => {
    await expect(
      call('deleteNode', { objectId: 'root', expectedRevisionId: 'root-initial' }),
    ).rejects.toThrow(/root/)
    await expect(
      call('renameNode', { objectId: 'root', expectedRevisionId: 'root-initial', title: 'new' }),
    ).rejects.toThrow(/root/)
  })
})

describe.skipIf(!available)('a history longer than one page', () => {
  /**
   * More versions than one page holds, which is where the table's own order
   * stops being any use: it sorts on `revisionId`, a random UUID, and a `Limit`
   * is applied before anything is sorted. Fifty asked for and ordered
   * afterwards is fifty arbitrary revisions — and the one somebody just wrote
   * need not be among them.
   */
  it('puts the newest first and lets the older ones be reached', async () => {
    const created = await call('createObject', { kind: 'note', title: 'much revised', content: '0' })
    const objectId = String(created.objectId)

    let revisionId = String(created.revisionId)
    const order: string[] = [revisionId]
    for (let i = 1; i <= 60; i += 1) {
      const written = await call('updateObject', {
        objectId,
        expectedRevisionId: revisionId,
        content: String(i),
      })
      revisionId = String(written.revisionId)
      order.push(revisionId)
    }

    const first = await call('listRevisions', { objectId, limit: 50 })
    const page = (first.items as { revisionId: string }[]).map((item) => item.revisionId)

    // The version this object is, at the top. Sixty-one revisions in, the old
    // query could return a page without it at all.
    expect(page[0]).toBe(revisionId)
    expect(page).toHaveLength(50)
    expect(page).toEqual(order.slice().reverse().slice(0, 50))

    // And the rest are reachable, which they were not: the position a cursor
    // would have carried was a position in id order.
    expect(first.cursor).toBeTruthy()
    const second = await call('listRevisions', { objectId, limit: 50, cursor: first.cursor })
    const rest = (second.items as { revisionId: string }[]).map((item) => item.revisionId)
    expect(rest).toEqual(order.slice().reverse().slice(50))
    expect(second.cursor).toBeFalsy()
  }, 120_000)
})

describe.skipIf(!available)('a file whose bytes have not arrived', () => {
  it('is not in its parent listing, and does not count against emptying it', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'awaiting',
    })
    const pending = await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'half-uploaded.bin',
      unlisted: true,
    })

    // Nothing shown that cannot be opened, and not only in the tree. Hiding it
    // from the directory and leaving it in the kind listing would put an empty
    // file in front of everyone who reads files any other way.
    const listing = await call('listDirectory', { parentObjectId: dir.objectId })
    expect(listing.items).toEqual([])

    const byKind = await call('listObjectsByKind', { kind: 'file', limit: 100 })
    expect(
      (byKind.items as { objectId: string }[]).map((item) => item.objectId),
    ).not.toContain(pending.objectId)

    // `kindTitlePk` is withheld too. Nothing queries that index yet, so this is
    // asserted on the row rather than through a reader that does not exist.

    const { Item: row } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: pending.objectId },
      }),
    )
    expect(row?.kindUpdatedPk).toBeUndefined()
    expect(row?.kindTitlePk).toBeUndefined()
    // It is waited for, and the sweep knows until when.
    expect(row?.pendingUntil).toBeTruthy()
    expect(row?.pendingPk).toBeTruthy()

    // And the counter counts what is shown, so the directory can still be
    // tidied away — a node nobody can see is not a reason to refuse.
    const { Item: facet } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(facet?.childCount).toBe(0)

    // Deleting it takes nothing off a count it was never in.
    await call('deleteNode', {
      objectId: pending.objectId,
      expectedRevisionId: pending.revisionId,
    })
    const { Item: after } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(after?.childCount).toBe(0)
  })

  it('is shown as usual when the caller did not ask to withhold it', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'ordinary',
    })
    await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'plain.txt',
      content: 'x',
    })

    const listing = await call('listDirectory', { parentObjectId: dir.objectId })
    expect((listing.items as { title: string }[]).map((item) => item.title)).toEqual(['plain.txt'])
  })
})

/**
 * What a capture can be found by afterwards.
 *
 * The tags are the whole point of the call: a line written with no anchor sits
 * in the inbox, which anybody can read, and is reached from the work it came
 * out of by nothing at all. So this reads the tasks back the way an agent
 * picking up that work would — by the repo tag they were captured against.
 */
describe.skipIf(!available)('capturing against anchors', () => {
  const repo = 'repo:github.com/heavymoons/alayashiki'

  it('files a line under the anchor it was given, unaltered', async () => {
    const written = await call('capture', { items: ['stop losing the repo tag'], anchors: [repo] })
    const { objectId } = (written.items as { objectId: string }[])[0]!

    const found = await call('listTasksByTag', { tags: [repo] })
    const task = (found.items as { objectId: string; tags: string[] }[]).find(
      (item) => item.objectId === objectId,
    )
    expect(task).toBeTruthy()
    // The defect this replaces: `project:` prefixed onto a tag that already had
    // a namespace, producing one nobody would ever search for.
    expect(task!.tags).toContain(repo)
    expect(task!.tags).not.toContain(`project:${repo}`)
  })

  it('still adds the namespace for a caller passing a bare project name', async () => {
    const written = await call('capture', { items: ['the old way round'], project: 'alayashiki' })
    const { objectId } = (written.items as { objectId: string }[])[0]!

    const found = await call('listTasksByTag', { tags: ['project:alayashiki'] })
    expect((found.items as { objectId: string }[]).map((item) => item.objectId)).toContain(objectId)
  })

  it('keeps the namespace an old caller passed on the compatibility argument', async () => {
    // The one broken tag in a real workspace came in this way round, and a
    // caller still passing a repo tag here would keep making more of them.
    const written = await call('capture', { items: ['the old argument, a repo tag'], project: repo })
    const { objectId } = (written.items as { objectId: string }[])[0]!

    const found = await call('listTasksByTag', { tags: [repo] })
    const task = (found.items as { objectId: string; tags: string[] }[]).find(
      (item) => item.objectId === objectId,
    )
    expect(task).toBeTruthy()
    expect(task!.tags).not.toContain(`project:${repo}`)
  })

  it('accepts a full batch for that caller, as it always did', async () => {
    const written = await call('capture', {
      items: [Array.from({ length: 20 }, (_, i) => `old caller line ${i}`).join('\n')],
      project: 'alayashiki',
    })
    expect(written.items as unknown[]).toHaveLength(20)
  })

  it('takes fewer lines the more anchors they carry, and says so', async () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `crowded line ${i}`).join('\n')

    await expect(
      call('capture', { items: [lines(17)], anchors: [repo, 'project:alayashiki'] }),
    ).rejects.toThrow(/at most 16 lines .* with 2 routing tags/)
    const fits = await call('capture', {
      items: [lines(16)],
      anchors: [repo, 'project:alayashiki'],
    })
    expect(fits.items as unknown[]).toHaveLength(16)
  })

  it('counts the compatibility argument against the same three', async () => {
    await expect(
      call('capture', {
        items: ['too many places to file this'],
        anchors: [repo, 'url:example.com/a', 'topic:cursor'],
        project: 'alayashiki',
      }),
    ).rejects.toThrow(/at most 3 routing tags; this has 4/)
  })

  it('refuses to decide who does it', async () => {
    await expect(
      call('capture', { items: ['not yours to take yet'], anchors: [repo, 'context:agent'] }),
    ).rejects.toThrow(/decides nothing/)
  })
})
