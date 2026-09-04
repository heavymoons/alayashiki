import { createHash, randomUUID } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { INLINE_CONTENT_LIMIT_BYTES, WORKSPACE_ID } from '../../shared/constants'
import {
  actorPk,
  actorSk,
  kindUpdatedSk,
  normalizeName,
  parentNameSk,
  tagSk,
  workspaceObjectId,
  wsUpdatedSk,
} from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Writing back what a file turned out to be, and the two things that have to be
 * true for it to be published.
 *
 * The pair is the whole point of this path, and a suite that only checked one
 * of them would pass with the other deleted. So each condition gets a case in
 * which it is the *only* one that can refuse: one where the object has moved on
 * and the bytes have not, and one where the bytes have been replaced and the
 * revision the caller holds is the current one. Take either condition out of
 * the transaction and exactly one of these stops failing.
 *
 * Both handlers run for real, against a real DynamoDB and a bucket that behaves
 * like one. The replacement in the second case is a genuine
 * `initiate → PUT → complete`, because a fixture writing those rows by hand
 * would be a fixture asserting the invariant it is supposed to be testing.
 */
const suffix = `desc${Date.now()}`
const bucket = 'alayashiki-describe-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let objects: Handler
let artifacts: Handler
let fake: FakeS3
let s3: S3Client

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  objects({ typeName: 'Mutation', fieldName, arguments: args, identity })

const callArtifacts = (fieldName: string, args: Record<string, unknown>) =>
  artifacts({ typeName: 'Mutation', fieldName, arguments: args, identity })

const objectRow = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const revisionRow = async (objectId: string, revisionId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectRevision', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const facetRow = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('FileFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const tagRows = async (objectId: string) => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectTag', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return Items ?? []
}

/** A file with bytes behind it, made the way an agent makes one. */
const drop = async (name: string, extra: Record<string, unknown> = {}) => {
  const dropped = await call('putFile', {
    name,
    contentBase64: Buffer.from(`bytes of ${name}`).toString('base64'),
    declaredMimeType: 'image/png',
    ...extra,
  })
  const objectId = String(dropped.objectId)
  const revisionId = String(dropped.revisionId)
  const revision = await revisionRow(objectId, revisionId)
  return { objectId, revisionId, artifactId: String(revision?.artifactId) }
}

/** Replaces a file's bytes exactly as the upload path does, and says what it wrote. */
const replaceBytes = async (objectId: string, expectedRevisionId: string) => {
  const body = Buffer.from('different bytes entirely')
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = await callArtifacts('initiateUpload', {
    objectId,
    size: body.length,
    checksumSha256,
    retention: 'permanent',
  })
  const artifactId = String(initiated.artifactId)
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `pending/${artifactId}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  const committed = await callArtifacts('completeUpload', {
    artifactId,
    objectId,
    expectedRevisionId,
  })
  return { artifactId, revisionId: String(committed.revisionId) }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  // Read by the SDK at construction, so it has to be set before either handler
  // module builds the clients it will use for the whole run.
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler: objects } = (await import('./handler')) as never)
  ;({ handler: artifacts } = (await import('../artifacts/handler')) as never)
  s3 = new S3Client({})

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
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('describing a file', () => {
  it('puts what was written where a reader who never opens the file will see it', async () => {
    const file = await drop('screenshot.png')

    // What every upload path leaves behind: a name, and a body nobody wrote.
    // This is the state the whole path exists to end.
    expect((await objectRow(file.objectId))?.snippet).toBe('')

    const text = 'A screenshot of the sign-in screen, with the password field showing an error.'
    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: text,
    })

    const object = await objectRow(file.objectId)
    // `listChanges` returns this without reading a revision, so the feed shows
    // what the file is from here on.
    expect(object?.snippet).toBe(text)
    expect(object?.currentRevisionId).toBe(written.revisionId)
    expect(object?.title).toBe('screenshot.png')

    const revision = await revisionRow(file.objectId, String(written.revisionId))
    expect(revision?.content).toBe(text)
    expect(revision?.parentRevisionId).toBe(file.revisionId)
  })

  it('carries the whole snapshot of the bytes it is about onto the new revision', async () => {
    const file = await drop('kept.png', { retention: 'ephemeral' })
    const before = await revisionRow(file.objectId, file.revisionId)

    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: 'A red square, 1px.',
    })
    const after = await revisionRow(file.objectId, String(written.revisionId))

    // Every field, not just the id. A revision missing the version, the key or
    // the deadline stops being able to say what it names — `getDownloadUrl`
    // reads all of them off the revision precisely so that it survives the
    // artifact row expiring.
    for (const field of [
      'artifactId',
      'artifactVersionId',
      'artifactChecksumSha256',
      'artifactSize',
      'artifactDeclaredMimeType',
      'artifactS3Key',
      'artifactExpiresAt',
    ]) {
      expect(before?.[field], `${field} was not set up`).toBeDefined()
      expect(after?.[field], `${field} was not carried forward`).toEqual(before?.[field])
    }
  })

  it('moves the tag rows it left in place, so tag listings show it where it now belongs', async () => {
    const file = await drop('tagged.png', { tags: ['topic:onboarding'] })
    const before = (await tagRows(file.objectId)).find((row) => row.tag === 'topic:onboarding')
    expect(before).toBeDefined()

    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: 'The onboarding flow, third step.',
    })

    // `byTag` is ordered by this key. Left behind, the file would sit in every
    // tag listing at the time it was dropped rather than the time it was
    // described.
    const after = (await tagRows(file.objectId)).find((row) => row.tag === 'topic:onboarding')
    expect(after?.tagSk).toBe(tagSk(String(written.updatedAt), file.objectId))
    expect(after?.tagSk).not.toBe(before?.tagSk)
  })

  it('refuses when the object moved on, though the bytes it names have not', async () => {
    const file = await drop('described-twice.png')
    await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: 'A first look.',
    })

    // The bytes are untouched, so the facet still names this very artifact:
    // the condition on it passes, and only the compare-and-swap on the revision
    // can refuse. Somebody else wrote a description in between, and overwriting
    // it silently is what this stops.
    expect((await facetRow(file.objectId))?.currentArtifactId).toBe(file.artifactId)

    await expect(
      call('describeFile', {
        objectId: file.objectId,
        artifactId: file.artifactId,
        expectedRevisionId: file.revisionId,
        content: 'A second look, written over the first.',
      }),
    ).rejects.toThrow(/conflict: this file changed since you read it/)
  })

  it('refuses when the bytes were replaced, though the revision it names is current', async () => {
    const file = await drop('replaced.png', { retention: 'permanent' })
    const replacement = await replaceBytes(file.objectId, file.revisionId)

    // The state an agent reaches by doing the obvious thing: it looked at the
    // old bytes, lost a conflict, re-read the file to get a current revision id,
    // and is about to describe what it saw. The revision compare-and-swap has
    // nothing to object to.
    const object = await objectRow(file.objectId)
    expect(object?.currentRevisionId).toBe(replacement.revisionId)
    expect((await facetRow(file.objectId))?.currentArtifactId).toBe(replacement.artifactId)

    await expect(
      call('describeFile', {
        objectId: file.objectId,
        artifactId: file.artifactId,
        expectedRevisionId: replacement.revisionId,
        content: 'A description of bytes that are no longer what this file is.',
      }),
    ).rejects.toThrow(/conflict: this file changed since you read it/)

    // And nothing was published. This is the failure the pair exists to
    // prevent: one artifact's description standing as another's snippet.
    expect((await objectRow(file.objectId))?.snippet).toBe('')
    expect((await objectRow(file.objectId))?.currentRevisionId).toBe(replacement.revisionId)
  })

  it('accepts the replacement once it is the replacement being described', async () => {
    const file = await drop('replaced-then-described.png', { retention: 'permanent' })
    const replacement = await replaceBytes(file.objectId, file.revisionId)

    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: replacement.artifactId,
      expectedRevisionId: replacement.revisionId,
      content: 'The new bytes, described.',
    })

    // The other half of the previous case: refusing a stale pair is only right
    // if the current pair goes through, and the snapshot that comes forward is
    // the replacement's rather than the one that was described first.
    const revision = await revisionRow(file.objectId, String(written.revisionId))
    expect(revision?.artifactId).toBe(replacement.artifactId)
    expect((await objectRow(file.objectId))?.snippet).toBe('The new bytes, described.')
  })

  it('refuses a revision that names no bytes at all', async () => {
    const created = await call('createNode', {
      kind: 'file',
      parentObjectId: 'root',
      title: 'never-uploaded.bin',
    })

    // A file before its first upload. There is no snapshot to carry forward, and
    // inventing an empty one would make the revision claim bytes it has not got
    // — which is exactly what every reader takes a snapshot to mean.
    await expect(
      call('describeFile', {
        objectId: created.objectId,
        artifactId: 'whatever-was-guessed',
        expectedRevisionId: created.revisionId,
        content: 'Something about nothing.',
      }),
    ).rejects.toThrow(/names no bytes/)
  })

  it('refuses a note, which has an ordinary write path of its own', async () => {
    const note = await call('createObject', { kind: 'note', title: 'not a file', content: 'x' })

    await expect(
      call('describeFile', {
        objectId: note.objectId,
        artifactId: 'none',
        expectedRevisionId: note.revisionId,
        content: 'A description of a note.',
      }),
    ).rejects.toThrow(/only a file/)
  })
})

/**
 * What a rename and a move have to leave alone.
 *
 * Both write a revision, and both used to build it out of two things they had
 * not read: `previous.content`, which is absent whenever the body is in the
 * bucket, and no artifact snapshot at all. So renaming a file emptied a long
 * description and made the file undownloadable, in one write, quietly.
 *
 * The two failures are separate and get separate cases, because one fix does
 * not imply the other: repairing the body while still dropping the snapshot
 * leaves a file with its text and no bytes, and the reverse leaves a file with
 * its bytes and no text. Each case here fails on its own when its own line is
 * taken out.
 */
describe.skipIf(!available)('renaming and moving a file that has something to lose', () => {
  /** Past the inline limit, so the body is in the bucket and not in the item. */
  const long = `A long description. ${'あ'.repeat(INLINE_CONTENT_LIMIT_BYTES)}`

  /** Whatever a revision's body is, read from wherever that revision put it. */
  const bodyOf = async (objectId: string, revisionId: string): Promise<string> => {
    const revision = await revisionRow(objectId, revisionId)
    if (!revision?.contentS3Key) return String(revision?.content ?? '')
    const stored = fake.versions(String(revision.contentS3Key)).at(-1)
    return stored ? stored.body.toString('utf8') : ''
  }

  /** A file with bytes, and a description too big to ride in the item. */
  const describedFile = async (name: string) => {
    const file = await drop(name)
    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: long,
    })
    return { ...file, revisionId: String(written.revisionId) }
  }

  it('keeps a description that lives in the bucket when the file is renamed', async () => {
    const file = await describedFile('long-description.png')
    const before = await revisionRow(file.objectId, file.revisionId)
    expect(before?.contentS3Key, 'the body should not be inline for this to test anything').toBeTruthy()

    const renamed = await call('renameNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      title: 'renamed.png',
    })

    // The new revision gets its own key — `storeBody` names one after the
    // revision, so nothing is ever overwritten and each revision keeps
    // resolving to the bytes it was written with. What matters either way is
    // that the words are still readable through it.
    const after = await revisionRow(file.objectId, String(renamed.revisionId))
    expect(after?.contentS3Key).toBeTruthy()
    expect(after?.contentS3Key).not.toBe(before?.contentS3Key)
    expect(await bodyOf(file.objectId, String(renamed.revisionId))).toBe(long)

    expect((await objectRow(file.objectId))?.title).toBe('renamed.png')
  })

  it('keeps naming its bytes when the file is renamed', async () => {
    const file = await describedFile('still-downloadable.png')

    const renamed = await call('renameNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      title: 'renamed-again.png',
    })

    // A revision with no snapshot is a revision that names no bytes, which is
    // what every reader takes it to mean — so without carrying it forward, a
    // rename was enough to make the file impossible to download.
    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
    expect(link.artifactId).toBe(file.artifactId)
    expect(link.revisionId).toBe(String(renamed.revisionId))

    // And still describable, which asks the same question of the same field
    // from the other side.
    await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: String(renamed.revisionId),
      content: 'Described after a rename.',
    })
    expect((await objectRow(file.objectId))?.snippet).toBe('Described after a rename.')
  })

  it('keeps a description that lives in the bucket when the file is moved', async () => {
    const elsewhere = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'elsewhere',
    })
    const file = await describedFile('moved-with-its-text.png')

    const moved = await call('moveNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      newParentObjectId: elsewhere.objectId,
    })

    expect(await bodyOf(file.objectId, String(moved.revisionId))).toBe(long)
  })

  it('keeps naming its bytes when the file is moved', async () => {
    const elsewhere = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'elsewhere-again',
    })
    const file = await describedFile('moved-with-its-bytes.png')

    const moved = await call('moveNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      newParentObjectId: elsewhere.objectId,
    })

    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
    expect(link.artifactId).toBe(file.artifactId)
    expect(link.revisionId).toBe(String(moved.revisionId))
  })
})

/**
 * Files that were renamed or moved before the revision carried what it named.
 *
 * Those writes copied no artifact fields, so the data already out there
 * includes files whose facet names an artifact and whose current revision names
 * nothing. Fixing the write path does not reach them: the fixed code would copy
 * the same absence forward, and `get_download_url` and `describe_file` would go
 * on refusing a file whose bytes are sitting in the bucket.
 *
 * The old shape is seeded directly, because the code that produced it is gone.
 * What is seeded is only the part that code wrote — a revision with no artifact
 * fields, the object pointed at it, the facet renamed — on top of a file made
 * for real by `putFile`, so the earlier revision that does carry the snapshot
 * is a genuine one.
 */
describe.skipIf(!available)('a file renamed before its revision carried what it named', () => {
  /** A rename as the old code performed it: the artifact fields simply absent. */
  const legacyRename = async (
    file: { objectId: string; revisionId: string },
    title: string,
  ): Promise<string> => {
    const revisionId = randomUUID()
    const now = new Date().toISOString()
    await db.send(
      new PutCommand({
        TableName: tableName('ObjectRevision', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, file.objectId),
          revisionId,
          workspaceId: WORKSPACE_ID,
          objectId: file.objectId,
          parentRevisionId: file.revisionId,
          content: '',
          contentBytes: 0,
          createdByActorId: member,
          createdAt: now,
          actorPk: actorPk(WORKSPACE_ID, member),
          actorSk: actorSk(now, revisionId),
          __typename: 'ObjectRevision',
        },
      }),
    )
    await db.send(
      new UpdateCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: file.objectId },
        UpdateExpression:
          'SET currentRevisionId = :rev, title = :title, normalizedTitle = :norm,' +
          ' updatedAt = :now, wsUpdatedSk = :wsSk, kindUpdatedSk = :kindSk',
        ExpressionAttributeValues: {
          ':rev': revisionId,
          ':title': title,
          ':norm': normalizeName(title),
          ':now': now,
          ':wsSk': wsUpdatedSk(now, file.objectId),
          ':kindSk': kindUpdatedSk(now, file.objectId),
        },
      }),
    )
    await db.send(
      new UpdateCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: file.objectId },
        UpdateExpression: 'SET normalizedName = :name, parentNameSk = :sk',
        ExpressionAttributeValues: {
          ':name': normalizeName(title),
          ':sk': parentNameSk(normalizeName(title), file.objectId),
        },
      }),
    )
    return revisionId
  }

  /** A file in exactly the state the old rename left behind. */
  const legacyFile = async (name: string) => {
    const file = await drop(name, { retention: 'permanent' })
    const revisionId = await legacyRename(file, `renamed-${name}`)
    // The state this whole block is about: the facet still names the bytes, and
    // the revision everything reads has forgotten them.
    expect((await facetRow(file.objectId))?.currentArtifactId).toBe(file.artifactId)
    expect((await revisionRow(file.objectId, revisionId))?.artifactId).toBeUndefined()
    return { ...file, revisionId }
  }

  it('hands out a link again, without waiting for anything to be written', async () => {
    const file = await legacyFile('legacy-link.png')

    // The read path recovers on its own, so a file nobody ever renames or
    // describes again is readable the moment this ships — which a migration
    // would have made conditional on the migration having run.
    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
    expect(link.artifactId).toBe(file.artifactId)
    expect(link.revisionId).toBe(file.revisionId)
  })

  it('lets it be described again, and writes back what it recovered', async () => {
    const file = await legacyFile('legacy-describe.png')

    const written = await call('describeFile', {
      objectId: file.objectId,
      artifactId: file.artifactId,
      expectedRevisionId: file.revisionId,
      content: 'Recovered, and described.',
    })

    const revision = await revisionRow(file.objectId, String(written.revisionId))
    expect(revision?.artifactId).toBe(file.artifactId)
    expect(revision?.artifactS3Key).toBeTruthy()
  })

  it('puts the snapshot back when it is renamed, and needs no recovery after that', async () => {
    const file = await legacyFile('legacy-rename.png')

    const first = await call('renameNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      title: 'repaired.png',
    })
    expect((await revisionRow(file.objectId, String(first.revisionId)))?.artifactId).toBe(
      file.artifactId,
    )

    // Take the facet's answer away. Whatever the second rename carries now, it
    // cannot have come from a recovery — which is what "self-healing" has to
    // mean if it means anything: the repair is on the revision, not repeated.
    await db.send(
      new UpdateCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: file.objectId },
        UpdateExpression: 'REMOVE currentArtifactId',
      }),
    )

    const second = await call('renameNode', {
      objectId: file.objectId,
      expectedRevisionId: String(first.revisionId),
      title: 'repaired-again.png',
    })
    expect((await revisionRow(file.objectId, String(second.revisionId)))?.artifactId).toBe(
      file.artifactId,
    )
  })

  it('puts the snapshot back when it is moved', async () => {
    const elsewhere = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'legacy-destination',
    })
    const file = await legacyFile('legacy-move.png')

    const moved = await call('moveNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      newParentObjectId: elsewhere.objectId,
    })

    expect((await revisionRow(file.objectId, String(moved.revisionId)))?.artifactId).toBe(
      file.artifactId,
    )
  })

  it('refuses rather than offering bytes no revision ever recorded', async () => {
    const file = await legacyFile('legacy-mismatch.png')
    await db.send(
      new UpdateCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: file.objectId },
        UpdateExpression: 'SET currentArtifactId = :a',
        ExpressionAttributeValues: { ':a': 'an-artifact-nothing-recorded' },
      }),
    )

    // Recovery matches the artifact id or gives up. Taking the newest snapshot
    // lying about would answer with some other bytes under this file's name,
    // which is worse than the refusal it replaced.
    await expect(callArtifacts('getDownloadUrl', { objectId: file.objectId })).rejects.toThrow(
      /no uploaded body/,
    )
  })

  it('leaves an older revision recording what it recorded, which is nothing', async () => {
    const file = await legacyFile('legacy-history.png')
    const repaired = await call('renameNode', {
      objectId: file.objectId,
      expectedRevisionId: file.revisionId,
      title: 'history-repaired.png',
    })

    // The facet says what the file is now and nothing about what it was. Asked
    // for the revision that recorded no bytes, the honest answer is still that
    // it recorded no bytes — handing over today's under its date would make the
    // history say something that never happened.
    await expect(
      callArtifacts('getDownloadUrl', { objectId: file.objectId, revisionId: file.revisionId }),
    ).rejects.toThrow(/no uploaded body/)

    // While the current one, repaired, resolves.
    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
    expect(link.revisionId).toBe(String(repaired.revisionId))
  })
})
