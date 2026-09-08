import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { BACKFILL_COMPLETE_PHASE, SWEEP_GRACE_MS, WORKSPACE_ID } from '../../shared/constants'
import { parentNamePk, parentNameSk, wsUpdatedPk } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The path an agent actually has to a purged file's bytes.
 *
 * `view_file` does not fetch anything itself: it asks `get_download_url` for a
 * link and then reads it. Both take `revisionId` from the caller, so an agent
 * naming the revision from a moment before a purge was asking for the one
 * artifact version the worker had not reached — and getting it, freshly signed,
 * for as long as that took. An agent may not *request* a purge; being able to
 * read the contents of one is the same door seen from the other side.
 *
 * So this drives the tools rather than the resolver. `callAppSync` is replaced
 * with a dispatcher onto the real handlers, under an IAM identity with an
 * `actorId` argument — which is exactly the shape the MCP handler signs with,
 * and the shape whose refusal has to be observed here rather than assumed from
 * the resolver's own test.
 */
const suffix = `mcpfile${Date.now()}`
const bucket = 'alayashiki-mcp-purge-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type Tool = {
  name: string
  handler: (
    args: Record<string, unknown>,
    ctx: { actorId: string; agent: string },
    budgetRemaining: number,
  ) => Promise<unknown>
}

let objects: Handler
let artifacts: Handler
let toolByName: Map<string, Tool>
let fake: FakeS3

const member = 'member-1'
const ctx = { actorId: member, agent: 'test-agent' }

/** Whichever handler owns the field the document names. */
const OWNERS: Record<string, 'objects' | 'artifacts'> = {
  putFile: 'objects',
  getDownloadUrl: 'artifacts',
}

const useTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const tool = toolByName.get(name)
  if (!tool) throw new Error(`no tool named ${name}`)
  return tool.handler(args, ctx, 4 * 1024 * 1024)
}

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint

  // The switch, turned on for this file and only this file — the shipped value
  // refuses every purge, and these tests are about what happens after one.
  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  ;({ handler: objects } = (await import('../objects/handler')) as never)
  ;({ handler: artifacts } = (await import('../artifacts/handler')) as never)

  /*
   * AppSync, replaced by the resolvers it would have reached.
   *
   * A mock that answered on its own would make this a test of the mock. This
   * one reads which field the tool's document names and calls the handler that
   * owns it, with the identity an IAM-signed call carries: no `sub`, and the
   * actor travelling as an argument.
   */
  vi.doMock('./appsync', () => ({
    callAppSync: async (query: string, variables: Record<string, unknown>) => {
      const field = Object.keys(OWNERS).find((name) => query.includes(`${name}(`))
      if (!field) throw new Error(`nothing dispatches ${query.slice(0, 60)}`)
      const handler = OWNERS[field] === 'objects' ? objects : artifacts
      const answer = await handler({
        typeName: query.trimStart().startsWith('query') ? 'Query' : 'Mutation',
        fieldName: field,
        arguments: variables,
        identity: { userArn: 'arn:aws:sts::1:assumed-role/mcp/agent' },
      })
      return { [field]: answer }
    },
  }))
  ;({ toolByName } = (await import('./tools')) as never)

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
        wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: 'root',
        normalizedName: 'root',
        childCount: 0,
        parentNamePk: parentNamePk(WORKSPACE_ID, 'root'),
        parentNameSk: parentNameSk('root', 'root'),
      },
    }),
  )
  // The other gate: a backfill that finished long enough ago to have settled.
  await db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: {
        phase: BACKFILL_COMPLETE_PHASE,
        finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
      },
    }),
  )
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('an agent reading a file that has been purged', () => {
  it('is refused by both tools, naming the revision from before the purge', async () => {
    // A tool answers with the whole GraphQL `data`, so the write is under its
    // own field name — the dispatcher above returns exactly what AppSync would.
    const { putFile: dropped } = (await useTool('put_file', {
      name: 'agent-readable.txt',
      bucket: 'mcp-purged',
      contentBase64: Buffer.from('the secret an agent must not read back').toString('base64'),
      declaredMimeType: 'text/plain',
      retention: 'permanent',
    })) as { putFile: { objectId: string; revisionId: string } }

    // The link works before the purge, so the refusal afterwards is about the
    // purge rather than about anything this fixture failed to set up.
    const { getDownloadUrl: before } = (await useTool('get_download_url', {
      objectId: dropped.objectId,
      revisionId: dropped.revisionId,
    })) as { getDownloadUrl: { url: string } }
    expect(before.url).toContain('committed/')

    // Requested by a person, which is the only way it can be requested.
    await objects({
      typeName: 'Mutation',
      fieldName: 'purgeObject',
      arguments: { objectId: dropped.objectId },
      identity: { sub: member },
    })

    expect(
      await refusal(
        useTool('get_download_url', {
          objectId: dropped.objectId,
          revisionId: dropped.revisionId,
        }),
      ),
    ).toContain('purged')

    /*
     * And `view_file`, which is the one that would have handed the bytes
     * themselves back as an image. It is refused at the link rather than after
     * fetching, so nothing is read out of the bucket at all.
     */
    expect(
      await refusal(
        useTool('view_file', { objectId: dropped.objectId, revisionId: dropped.revisionId }),
      ),
    ).toContain('purged')
    expect(fake.events.filter((seen) => seen.operation === 'get')).toEqual([])
  })
})
