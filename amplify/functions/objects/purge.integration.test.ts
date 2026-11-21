import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { hashApiKey } from '../../shared/token'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Purging one file (#231), through the objects handler, against DynamoDB
 * Local and the fake bucket.
 *
 * Driven the way a caller drives it — a person signed in, or the MCP handler
 * with the key it authenticated — and read back from the row, the audit table
 * and the bucket: who is refused and with which word, what the row and the
 * list say afterwards, that nothing is served, that a hold refuses the mark,
 * and that a purge stopped part-way is finished by the same call. The order
 * of the S3 requests themselves is held offline, in `shared/files-purge.test.ts`.
 */
const suffix = `purge${Date.now()}`
const bucket = 'alayashiki-purge-test'
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = { ...tableEnvironment(suffix), FILES_BUCKET: bucket }

type Answer = Record<string, unknown>
let handler: (event: unknown) => Promise<Answer>
let fake: FakeS3

const ADMIN = 'admin-purge'
const OTHER_ADMIN = 'admin-purge-other'
const MEMBER = 'member-purge'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

/** A signed-in person, or the MCP handler acting for a member with the key it authenticated. */
type As = { person: string } | { agent: string; key?: string | null }

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>, as: As = { person: ADMIN }) =>
  handler({
    typeName,
    fieldName,
    arguments:
      'person' in as
        ? args
        : { ...args, actorId: as.agent, agent: 'test-agent', ...(as.key !== undefined ? { credential: as.key } : {}) },
    identity: 'person' in as ? { sub: as.person } : AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })

type Purged = { fileId: string; pageId: string; versionsDeleted: number }
const purge = (fileId: string, as?: As) => call('Mutation', 'purgePageFile', { fileId }, as) as unknown as Promise<Purged>

const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`

/** A page with one file on it, uploaded and confirmed the way an agent does it. */
const uploaded = async (name = 'secret-plan.pdf', body = 'the bytes that should never have been here') => {
  const page = (await call('Mutation', 'writePage', { title: unique('purge'), content: 'body' })) as { pageId: string }
  const bytes = new TextEncoder().encode(body)
  const upload = (await call('Mutation', 'requestFileUpload', { pageId: page.pageId, name, sizeBytes: bytes.length })) as {
    fileId: string
    uploadUrl: string
    uploadHeaders: { name: string; value: string }[]
  }
  const sent = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: Object.fromEntries(
      upload.uploadHeaders.filter((header) => header.name !== 'Content-Length').map((h) => [h.name, h.value]),
    ),
    body: bytes,
  })
  expect(sent.status).toBe(200)
  await call('Query', 'fileUrl', { fileId: upload.fileId })
  return { pageId: page.pageId, fileId: upload.fileId, uploadUrl: upload.uploadUrl, uploadHeaders: upload.uploadHeaders }
}

const fileRow = async (fileId: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('PageFile', suffix), Key: { workspaceId: WORKSPACE_ID, fileId }, ConsistentRead: true }),
    )
  ).Item as Record<string, unknown> | undefined

const auditRows = async (fileId: string) =>
  ((await db.send(
    new QueryCommand({
      TableName: tableName('AuditEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )).Items ?? []).filter((row) => row.objectId === fileId)

const putMember = (memberId: string, role: string, status = 'active') =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId, cognitoSub: memberId, role, status, createdAt: 'now', updatedAt: 'now' },
    }),
  )

const putKey = async (token: string, memberId: string, extra: Record<string, unknown> = {}) => {
  await db.send(
    new PutCommand({
      TableName: tableName('ApiKey', suffix),
      Item: {
        tokenHash: hashApiKey(token),
        keyId: `key-${token}`,
        workspaceId: WORKSPACE_ID,
        memberId,
        createdAt: '2026-01-01T00:00:00.000Z',
        ...extra,
      },
    }),
  )
  return hashApiKey(token)
}

const setWorkspace = (update: string, values?: Record<string, unknown>) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: update,
      ...(values ? { ExpressionAttributeValues: values } : {}),
    }),
  )

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)
  await putMember(ADMIN, 'admin')
  await putMember(OTHER_ADMIN, 'admin')
  await putMember(MEMBER, 'member')
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterEach(() => {
  if (fake) fake.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await fake.close()
  await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('an administrator purges a file', () => {
  it('deletes every version of its bytes, leaves the placeholder, and keeps the row marked with no name', async () => {
    const file = await uploaded()
    const before = Date.now()
    const done = await purge(file.fileId)
    expect(done).toEqual({ fileId: file.fileId, pageId: file.pageId, versionsDeleted: 1 })

    const versions = fake.versions(`files/${file.fileId}`)
    expect(versions).toHaveLength(1)
    expect(versions[0]!.body.length).toBe(0)
    const row = (await fileRow(file.fileId))!
    expect(row).toMatchObject({ purgeState: 'purged', name: '', purgedByActorId: ADMIN, status: 'ready' })
    expect(row.purgeSentinelVersionId).toBe(versions[0]!.versionId)
    expect(versions[0]!.metadata).toEqual({ 'alayashiki-purge': row.purgeNonce })
    expect(Date.parse(String(row.purgedAt))).toBeGreaterThanOrEqual(before - 1000)
    // Who added it stays.
    expect(row.createdByActorId).toBe(ADMIN)
    // The page says one of its files was purged, so listings read names back
    // from the table — and nothing a page's history counts moved.
    const page = (
      await db.send(
        new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId: file.pageId }, ConsistentRead: true }),
      )
    ).Item!
    expect(typeof page.filesPurgedAt).toBe('string')
    expect(page.historyRedactedAt).toBeUndefined()
    // Never a delete without a version.
    for (const event of fake.events.filter((e) => e.operation === 'delete')) expect(event.versionId).toBeTruthy()
  })

  it('serves it no more, lists it with no name, and refuses the upload URL it was given', async () => {
    const file = await uploaded()
    await purge(file.fileId)
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: file.fileId }))).toBe('gone')

    const view = (await call('Query', 'readPage', { pageId: file.pageId })) as { files: Record<string, unknown>[] }
    expect(view.files).toHaveLength(1)
    expect(view.files[0]).toMatchObject({ fileId: file.fileId, name: '', purgeState: 'purged', purgedByActorId: ADMIN })
    expect(view.files[0]!.purgedAt).toBeTruthy()
    expect(JSON.stringify(view)).not.toContain('secret-plan.pdf')

    // An upload URL signed before the purge, sent again: the key has a current version that never goes.
    const late = await fetch(file.uploadUrl, {
      method: 'PUT',
      headers: Object.fromEntries(
        file.uploadHeaders.filter((header) => header.name !== 'Content-Length').map((h) => [h.name, h.value]),
      ),
      body: new TextEncoder().encode('late bytes, same length as the first!!!!!!'),
    })
    expect(late.status).toBe(412)
    expect(fake.versions(`files/${file.fileId}`)).toHaveLength(1)
  })

  it('is safe to send again: a purged file answers with nothing deleted, and no second audit row', async () => {
    const file = await uploaded()
    await purge(file.fileId)
    const row = await fileRow(file.fileId)
    const again = await purge(file.fileId)
    expect(again).toEqual({ fileId: file.fileId, pageId: file.pageId, versionsDeleted: 0 })
    expect(await fileRow(file.fileId)).toEqual(row)
    expect(await auditRows(file.fileId)).toHaveLength(1)
  })

  it('leaves an audit row of who, which file and page — and not the file name or the key', async () => {
    const file = await uploaded('the-name-to-forget.txt')
    const hash = await putKey('alk_purge_audit', ADMIN)
    await purge(file.fileId, { agent: ADMIN, key: hash })
    const rows = await auditRows(file.fileId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'purge', actorId: ADMIN, objectId: file.fileId })
    expect(String(rows[0]!.note)).toContain(file.pageId)
    const written = JSON.stringify(rows[0])
    for (const secret of ['the-name-to-forget', hash, 'alk_purge_audit']) expect(written).not.toContain(secret)
  })

  it('purges a file that was never uploaded: the placeholder goes in where there were no bytes', async () => {
    const page = (await call('Mutation', 'writePage', { title: unique('never'), content: 'b' })) as { pageId: string }
    const upload = (await call('Mutation', 'requestFileUpload', { pageId: page.pageId, name: 'never.bin', sizeBytes: 4 })) as {
      fileId: string
    }
    expect(await purge(upload.fileId)).toMatchObject({ versionsDeleted: 0 })
    expect(fake.versions(`files/${upload.fileId}`)).toHaveLength(1)
    expect((await fileRow(upload.fileId))?.status).toBe('pending')
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: upload.fileId }))).toBe('gone')
  })
})

describe.skipIf(!available)('what a purge refuses', () => {
  it('refuses a member who is not an administrator, signed in or through their own key, and marks nothing', async () => {
    const file = await uploaded()
    expect(await refusedWith(purge(file.fileId, { person: MEMBER }))).toBe('forbidden')
    const hash = await putKey('alk_purge_member', MEMBER)
    expect(await refusedWith(purge(file.fileId, { agent: MEMBER, key: hash }))).toBe('forbidden')
    expect((await fileRow(file.fileId))?.purgeState).toBeUndefined()
    expect(fake.versions(`files/${file.fileId}`)).toHaveLength(1)
  })

  it("refuses an administrator's revoked, expired, another member's or unknown key — and no key at all", async () => {
    const file = await uploaded()
    const revoked = await putKey('alk_purge_revoked', ADMIN, { revokedAt: '2026-01-02T00:00:00.000Z' })
    const expired = await putKey('alk_purge_expired', ADMIN, { expiresAt: '2026-01-02T00:00:00.000Z' })
    const foreign = await putKey('alk_purge_foreign', OTHER_ADMIN)
    for (const key of [revoked, expired, foreign, hashApiKey('alk_never_issued')]) {
      await expect(purge(file.fileId, { agent: ADMIN, key })).rejects.toThrow(/^forbidden: the API key is no longer valid$/)
    }
    expect(await refusedWith(purge(file.fileId, { agent: ADMIN }))).toBe('forbidden')
    expect((await fileRow(file.fileId))?.purgeState).toBeUndefined()
    expect(await auditRows(file.fileId)).toHaveLength(0)
  })

  it('refuses while an export or an import holds the workspace, and goes through once it is released', async () => {
    const file = await uploaded()
    try {
      await setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase, transferSince = :at', {
        ':id': 'export-p',
        ':kind': 'export',
        ':phase': 'exported',
        ':at': '2026-01-01T00:00:00.000Z',
      })
      await expect(purge(file.fileId)).rejects.toThrow(/^conflict: export export-p holds/)
      await setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase', {
        ':id': 'import-p',
        ':kind': 'import',
        ':phase': 'restoring',
      })
      expect(await refusedWith(purge(file.fileId))).toBe('importing')
    } finally {
      await setWorkspace('REMOVE transferId, transferKind, transferPhase, transferSince')
    }
    expect((await fileRow(file.fileId))?.purgeState).toBeUndefined()
    // Nothing in the bucket was touched while it was refused.
    expect(fake.versions(`files/${file.fileId}`)).toHaveLength(1)
    expect(fake.versions(`files/${file.fileId}`)[0]!.body.length).toBeGreaterThan(0)
    expect((await purge(file.fileId)).versionsDeleted).toBe(1)
  })

  it('refuses an unknown file as notFound:', async () => {
    expect(await refusedWith(purge('11111111-2222-4333-8444-555555555555'))).toBe('notFound')
  })
})

describe.skipIf(!available)('a purge that stops part-way', () => {
  it('leaves the file marked and unserved, says to send it again, and the same call finishes it', async () => {
    const file = await uploaded()
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.onRequest = (event) => {
      if (event.operation === 'delete') throw new Error('injected')
    }
    try {
      await expect(purge(file.fileId)).rejects.toThrow()
    } finally {
      fake.onRequest = undefined
      quiet.mockRestore()
    }
    const stopped = (await fileRow(file.fileId))!
    expect(stopped).toMatchObject({ purgeState: 'purging', name: '' })
    expect(stopped.purgedAt).toBeUndefined()
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: file.fileId }))).toBe('gone')

    const done = await purge(file.fileId)
    expect(done.versionsDeleted).toBe(1)
    const row = (await fileRow(file.fileId))!
    expect(row).toMatchObject({ purgeState: 'purged', purgeNonce: stopped.purgeNonce })
    expect(fake.versions(`files/${file.fileId}`)).toHaveLength(1)
    // One mark, so one audit row, however many calls it took.
    expect(await auditRows(file.fileId)).toHaveLength(1)
  })

  it('checks the caller again on the call that resumes it, and goes on while an export holds the workspace', async () => {
    const file = await uploaded()
    fake.onRequest = (event) => {
      if (event.operation === 'delete') throw new Error('injected')
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(purge(file.fileId)).rejects.toThrow()
    } finally {
      fake.onRequest = undefined
      quiet.mockRestore()
    }
    // A member is refused the resume too.
    expect(await refusedWith(purge(file.fileId, { person: MEMBER }))).toBe('forbidden')
    expect((await fileRow(file.fileId))?.purgeState).toBe('purging')
    try {
      await setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase', {
        ':id': 'export-resume',
        ':kind': 'export',
        ':phase': 'exporting',
      })
      // An export started after the mark skips the row, so a resume is not held back by it.
      expect((await purge(file.fileId)).versionsDeleted).toBe(1)
    } finally {
      await setWorkspace('REMOVE transferId, transferKind, transferPhase')
    }
    expect((await fileRow(file.fileId))?.purgeState).toBe('purged')
  })
})
