import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { cleanupOpenPk, workspacePageId } from '../../shared/keys'
import { localAvailable } from '../../testing/local'
import {
  commentOn,
  createPage,
  deleteToCompletion,
  exportToCompletion,
  failureOf,
  startExportFixture,
  verifyFiles,
  archiveOf,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * The exports that must not happen, and the ones that must not pretend to.
 *
 * Two kinds of case, and they end differently on purpose. A **refusal** is
 * decided before anything is taken — not a personal workspace, a purge already
 * under way — and leaves no hold and nothing in the bucket. A **failure** is
 * found part-way, in the data: a page that does not hold together although
 * nothing was written to it while it was read. That one keeps the hold, because
 * the archive it had begun is in the bucket.
 */
const available = await localAvailable()
let fx: Deployment

beforeAll(async () => {
  if (!available) return
  fx = await startExportFixture('exportno')
  await createPage(fx, 'Something', 'to export')
}, 240_000)

afterEach(async () => {
  if (!available) return
  fx.fake.onRequest = undefined
  fx.proxy.onRequest = undefined
  // Whatever a failing case left held is taken out through its own delete.
  const held = await workspaceRow(fx)
  if (held?.transferId) await deleteToCompletion(fx, String(held.transferId))
})

afterAll(async () => {
  if (!available) return
  await fx.close()
})

const exportKeys = () => fx.fake.keys().filter((key) => key.startsWith('exports/'))

const setPurpose = (purpose: string) =>
  fx.db.send(
    new UpdateCommand({
      TableName: fx.table('Workspace'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'SET purpose = :p',
      ExpressionAttributeValues: { ':p': purpose },
    }),
  )

describe.skipIf(!available)('an export refused before it takes anything', () => {
  it('refuses a workspace that is not personal', async () => {
    const before = exportKeys().length
    await setPurpose('project')
    try {
      expect(await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))).toBe(
        "export refused: only a personal workspace can be exported, and this one's purpose is project",
      )
      expect((await workspaceRow(fx))?.transferId).toBeUndefined()
      expect(exportKeys()).toHaveLength(before)
    } finally {
      await setPurpose('personal')
    }
  })

  it('refuses an export begun while a purge is open, and gives the hold back', async () => {
    const before = exportKeys().length
    const job = { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: 'job-open', kind: 'purge', objectId: 'obj-1', phase: 'requested' }
    await fx.db.send(new PutCommand({ TableName: fx.table('CleanupJob'), Item: job }))
    try {
      expect(await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))).toMatch(
        /^export refused: a purge is in progress \(job job-open for object obj-1\)/,
      )
      expect((await workspaceRow(fx))?.transferId).toBeUndefined()
      expect(exportKeys()).toHaveLength(before)
    } finally {
      await fx.db.send(
        new UpdateCommand({
          TableName: fx.table('CleanupJob'),
          Key: { jobPk: job.jobPk, jobId: job.jobId },
          UpdateExpression: 'SET kind = :other',
          ExpressionAttributeValues: { ':other': 'vocabulary' },
        }),
      )
    }
    // A vocabulary job is not a purge, and does not stand in the way.
    const { exportId } = await exportToCompletion(fx)
    expect((await verifyFiles(archiveOf(fx, exportId))).ok).toBe(true)
  })
})

describe.skipIf(!available)('an export that finds a page it will not paper over', () => {
  it('fails on a comment resolved by a revision the page does not have, and keeps the hold', async () => {
    const target = await createPage(fx, 'Broken', 'body')
    const sk = await commentOn(fx, target.pageId, 'resolved by nothing')
    // Not a state any writer leaves: a row changed underneath, with no page
    // transaction to say so, so every reading of the page agrees with itself.
    await fx.db.send(
      new UpdateCommand({
        TableName: fx.table('Comment'),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, target.pageId), commentSk: sk },
        UpdateExpression: 'SET resolvedRevisionId = :nowhere',
        ExpressionAttributeValues: { ':nowhere': 'r-nowhere' },
      }),
    )
    try {
      const said = await failureOf(exportToCompletion(fx))
      expect(said).toMatch(
        new RegExp(`^export failed: page ${target.pageId} does not hold together although nothing was written to it`),
      )
      expect(said).toContain('names resolvedRevisionId r-nowhere, which is not one of its revisions')
      const held = await workspaceRow(fx)
      expect(held?.transferPhase).toBe('exporting')
      expect(fx.fake.keys()).not.toContain(`exports/${String(held?.transferId)}/manifest.json`)
    } finally {
      await fx.db.send(
        new UpdateCommand({
          TableName: fx.table('Comment'),
          Key: { workspacePageId: workspacePageId(WORKSPACE_ID, target.pageId), commentSk: sk },
          UpdateExpression: 'REMOVE resolvedRevisionId',
        }),
      )
    }
  }, 120_000)

  it('fails on comment counts that are not the comments the page holds', async () => {
    const target = await createPage(fx, 'Miscounted', 'body')
    await fx.db.send(
      new UpdateCommand({
        TableName: fx.table('Page'),
        Key: { workspaceId: WORKSPACE_ID, pageId: target.pageId },
        UpdateExpression: 'SET activeCommentCount = :two',
        ExpressionAttributeValues: { ':two': 2 },
      }),
    )
    const said = await failureOf(exportToCompletion(fx))
    expect(said).toContain('activeCommentCount is 2; 0 of its comments are active')
    await fx.db.send(
      new UpdateCommand({
        TableName: fx.table('Page'),
        Key: { workspaceId: WORKSPACE_ID, pageId: target.pageId },
        UpdateExpression: 'SET activeCommentCount = :zero',
        ExpressionAttributeValues: { ':zero': 0 },
      }),
    )
  }, 120_000)
})
