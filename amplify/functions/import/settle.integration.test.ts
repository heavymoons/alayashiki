import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { pageIdsOf } from '../../shared/export-format'
import type { Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import type { DdbEvent } from '../../testing/ddb'
import {
  archiveOf,
  createPage,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
  importToCompletion,
  json,
  placeArchive,
  scanAll,
  startDeployment,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * The write that was already on its way when the hold went up.
 *
 * A page write asks the import gate before it sends its transaction (#118
 * §8-17), and the gate is a read of the `Workspace` row — so a request that
 * asked a moment before the hold existed is still on its way, and nothing in
 * the transaction it is about to send mentions the hold at all. No check the
 * import makes afterwards can see a write that has not landed.
 *
 * What is left is time. A writing Lambda gets `WRITE_REQUEST_TIMEOUT_SECONDS`
 * and no more, so after twice that nothing that was in flight still is. This is
 * the one suite that spends real seconds, because the thing under test *is* the
 * wait: everywhere else sets the window to zero.
 *
 * **And the wait has to survive being interrupted**, which is what the
 * `settling` phase is for. An invocation can run out of budget inside the
 * window or be killed in it, and the next one has to know that the deployment
 * has not been asked whether it is empty yet. So the phase says it, and an
 * import leaves `settling` only by having waited and asked.
 */
const available = await localAvailable()
const ID = 'settle'

/** Long enough to hold a write open inside it, short enough to be waited out in a test. */
const SETTLE_MS = 3_000

let source: Deployment
let archive: Map<string, Buffer>
const opened: Deployment[] = []

const freshDestination = async (name: string, settleMs: number): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination', { settleMs })
  opened.push(d)
  await placeArchive(archive, d, ID)
  return d
}

/** Every pageId the archive carries, none of which may exist in a refused destination. */
const archived = (): string[] => pageIdsOf(json<Manifest>(archive, 'manifest.json').files)

/**
 * Starts a page create, stops it dead before its transaction, and hands back
 * the way to let it go.
 *
 * The hook fires on the transaction rather than on the gate's read, so what is
 * held open is exactly the gap the settling window exists to cover: the gate
 * has been passed and the write has not landed.
 */
const frozenCreate = (d: Deployment) => {
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let frozen = (): void => undefined
  const atTheDoor = new Promise<void>((resolve) => {
    frozen = resolve
  })

  d.proxy.onRequest = async (event: DdbEvent) => {
    if (event.operation !== 'TransactWriteItems' || !event.transactTables?.includes(d.table('Page'))) return
    d.proxy.onRequest = undefined
    frozen()
    await held
  }
  const answer = failureOf(createPage(d, 'Written while the import was starting', 'in flight'))
  return { atTheDoor, release, answer }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('ssrc', 'member-source')
  await createPage(source, 'Plain', 'hello [[Second]]')
  await createPage(source, 'Second', 'and another', 'issue')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  archive = archiveOf(source, exported.exportId)
}, 300_000)

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('a write already in flight when an import takes the hold', () => {
  it('is found by the check, even when the wait was interrupted and resumed', async () => {
    const d = await freshDestination('swait', SETTLE_MS)
    const create = frozenCreate(d)
    await create.atTheDoor

    /*
     * The import begins and is stopped inside the window, where the invocation
     * that would have asked the question never got to it. The hold is up and
     * the phase records that the question is still outstanding.
     */
    const started = await d.runImport({ importId: ID }, Date.now() + 100)
    expect(started).toMatchObject({ complete: false, phase: 'settling', step: 'settling' })
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'settling' })

    // Interrupted again, and again, and it is still settling.
    for (let round = 0; round < 2; round += 1) {
      const again = await d.runImport({ importId: ID }, Date.now() + 100)
      expect(again).toMatchObject({ complete: false, phase: 'settling' })
      expect(await workspaceRow(d)).toMatchObject({ transferPhase: 'settling' })
    }

    // A write that asks the gate *now* is refused, phase and all: the gate asks
    // whether the hold is an import's, not which phase it is in.
    expect(await failureOf(createPage(d, 'During settling', 'no'))).toMatch(
      /^importing: an import is restoring this workspace: import settle is in phase settling/,
    )

    // The create lands, as it would have anyway: the request finishing on its
    // own, a moment after the hold went up.
    create.release()
    expect(await create.answer).toBe('it succeeded')

    // And once the window has passed, the invocation that gets through it asks
    // the question of a deployment that page is in.
    await pause(SETTLE_MS)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 120_000))
    expect(said).toMatch(/^import refused: this deployment is not empty: a Page row is already here/)

    // Nothing of the archive was written, and the hold has been given back.
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    const there = new Set((await scanAll(d, 'Page')).map((row) => String(row.pageId)))
    for (const pageId of archived()) expect(there.has(pageId), pageId).toBe(false)
    // The page that landed is untouched: refusing did not destroy what it
    // found, it only declined to write on top of it.
    expect(there.size).toBe(1)
  }, 180_000)

  it('is missed by the first question when the window is zero, and caught by the last', async () => {
    // The same ordering with the wait taken out — the mutation, run rather than
    // argued. The import asks its question before the create lands, finds the
    // deployment empty, and starts.
    const d = await freshDestination('snone', 0)
    const create = frozenCreate(d)
    await create.atTheDoor

    const started = await d.runImport({ importId: ID }, Date.now() - 1)
    expect(started.complete).toBe(false)
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'importing' })

    create.release()
    expect(await create.answer).toBe('it succeeded')

    // It is caught in the end — the last question before the archive is
    // deleted is asked of the deployment itself.
    const said = await failureOf(importToCompletion(d, ID))
    expect(said).toMatch(/^import conflict: this deployment holds .* the archive does not carry/)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
  }, 120_000)
})

describe.skipIf(!available)('an import that is past the question', () => {
  it('carries on without asking it again when its place is lost', async () => {
    const d = await freshDestination('sresume', 0)

    // Far enough in that the archive's own pages are in the deployment. From
    // here, "is it empty" has only one answer and it is the wrong question.
    let step = await d.runImport({ importId: ID }, Date.now() - 1)
    for (let round = 0; round < 200 && (await scanAll(d, 'Page')).length < 1; round += 1) {
      step = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    expect(step.complete).toBe(false)
    expect(await workspaceRow(d)).toMatchObject({ transferPhase: 'importing' })

    await d.bytes.send(new DeleteObjectCommand({ Bucket: d.bucket, Key: `imports/${ID}/import-progress.json` }))

    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    const there = new Set((await scanAll(d, 'Page')).map((row) => String(row.pageId)))
    for (const pageId of archived()) expect(there.has(pageId), pageId).toBe(true)
  }, 180_000)
})
