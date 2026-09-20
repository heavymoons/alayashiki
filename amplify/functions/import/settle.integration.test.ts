import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MAX_TRANSACT_ACTIONS, captureMaxItems } from '../../shared/constants'
import { objectPath } from '../../shared/export-format'
import type { Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import type { DdbEvent } from '../../testing/ddb'
import {
  archiveOf,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
  importToCompletion,
  json,
  note,
  placeArchive,
  scanAll,
  startDeployment,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * The write that was already on its way when the hold went up.
 *
 * Every ordinary write carries the fence as a condition inside its own
 * transaction, and is refused. Four cannot: their transactions are sized to
 * fill `MAX_TRANSACT_ACTIONS` exactly, so at that ceiling there is no action
 * left to spend on a fence and the question is asked at the door instead. A
 * request that passed *that* question a moment before the hold existed is still
 * on its way, and nothing in the transaction it is about to send mentions the
 * hold at all. No check the import makes afterwards can see a write that has
 * not landed.
 *
 * What is left is time. A writing Lambda gets `WRITE_REQUEST_TIMEOUT_SECONDS`
 * and no more, so after twice that nothing that was in flight still is. This is
 * the one suite that spends real seconds, because the thing under test *is* the
 * wait: everywhere else sets the window to zero.
 *
 * **And the wait has to survive being interrupted**, which is what the
 * `settling` phase is for. An invocation can run out of budget inside the
 * window or be killed in it, and the next one has to know that the deployment
 * has not been asked whether it is empty yet. The bucket cannot say: an import
 * that has not started and one whose place was lost look identical there. So
 * the phase says it, and an import leaves `settling` only by having waited and
 * asked.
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

/** Every objectId the archive carries, none of which may exist in a refused destination. */
const archived = (): string[] =>
  json<Manifest>(archive, 'manifest.json')
    .files.map((file) => file.path)
    .filter((path) => path.startsWith('objects/'))
    .map((path) => path.slice('objects/'.length, -'.json'.length))

/**
 * A `capture` filling a transaction exactly, so that it is the unfenced case.
 *
 * `captureMaxItems(1)` is the number of lines that, with one routing tag, comes
 * to a hundred actions. There is no hundred-and-first for a fence, which is the
 * whole reason this write depends on the settling window rather than on a
 * condition of its own.
 */
const atTheCeiling = (d: Deployment) =>
  d.call('capture', {
    items: Array.from({ length: captureMaxItems(1) }, (_, at) => `line ${at}`),
    anchors: ['project:while-the-import-was-starting'],
  })

/**
 * Starts that capture, stops it dead before its transaction, and hands back the
 * way to let it go.
 *
 * The hook fires on the transaction rather than on the door read, so what is
 * held open is exactly the gap the settling window exists to cover: the door
 * has been passed and the write has not landed.
 */
const frozenCapture = (d: Deployment) => {
  let actions = 0
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let frozen = (): void => undefined
  const atTheDoor = new Promise<void>((resolve) => {
    frozen = resolve
  })

  d.proxy.onRequest = async (event: DdbEvent) => {
    if (event.operation !== 'TransactWriteItems') return
    d.proxy.onRequest = undefined
    actions = (event.transactTables ?? []).length
    frozen()
    await held
  }
  const answer = failureOf(atTheCeiling(d))
  return { atTheDoor, release, answer, actionsSent: () => actions }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('ssrc', 'member-source', { backfillSettled: true })
  await note(source, 'plain', 'hello', ['topic:settle'])
  await note(source, 'second', 'and another')
  await source.runBackfill()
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
    const capture = frozenCapture(d)
    await capture.atTheDoor
    // The transaction fills the hundred exactly, so there is no action left for
    // a fence and this is the case that depends on the wait. If this ever stops
    // being true the write would be fenced and this test would pass for a
    // reason it is not about.
    expect(capture.actionsSent()).toBe(MAX_TRANSACT_ACTIONS)

    /*
     * The import begins and is stopped inside the window — the case the review
     * found, where the invocation that would have asked the question never got
     * to it. The hold is up and the phase records that the question is still
     * outstanding.
     */
    const started = await d.runImport({ importId: ID }, Date.now() + 100)
    expect(started).toMatchObject({ complete: false, phase: 'settling', step: 'settling' })
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'settling' })

    // Interrupted again, and again, and it is still settling: nothing carries
    // an import past the question by accident.
    for (let round = 0; round < 2; round += 1) {
      const again = await d.runImport({ importId: ID }, Date.now() + 100)
      expect(again).toMatchObject({ complete: false, phase: 'settling' })
      expect(await workspaceRow(d)).toMatchObject({ transferPhase: 'settling' })
    }

    // A write that starts *now* is refused, phase and all: the fence asks
    // whether the hold is an import's, not which phase it is in, so `settling`
    // stops ordinary writes exactly as `importing` does.
    expect(
      await failureOf(d.call('createObject', { kind: 'note', title: 'during settling', content: 'no' })),
    ).toMatch(/^an import is restoring this workspace: import settle is in phase settling/)

    // The capture lands, as it would have anyway: this is the request finishing
    // on its own, a moment after the hold went up.
    capture.release()
    expect(await capture.answer).toBe('it succeeded')

    // And once the window has passed, the invocation that gets through it asks
    // the question of a deployment that capture is in.
    await pause(SETTLE_MS)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 120_000))
    expect(said).toMatch(/^import refused: this deployment is not empty/)

    // Nothing of the archive was written, and the hold has been given back:
    // this is a refusal to start rather than a half-restored deployment.
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    const there = new Set((await scanAll(d, 'Object')).map((row) => String(row.objectId)))
    for (const objectId of archived()) expect(there.has(objectId), objectId).toBe(false)
    expect(await scanAll(d, 'ObjectBlob')).toEqual([])
    // The capture's own tasks are untouched: refusing did not destroy what it
    // found, it only declined to write on top of it.
    expect(there.size).toBe(captureMaxItems(1) + 1)
  }, 180_000)

  it('is missed entirely when the window is zero, which is what the window buys', async () => {
    // The same ordering with the wait taken out — the mutation, run rather than
    // argued. The import asks its question before the capture lands, finds the
    // deployment empty, and starts.
    const d = await freshDestination('snone', 0)
    const capture = frozenCapture(d)
    await capture.atTheDoor

    const started = await d.runImport({ importId: ID }, Date.now() - 1)
    expect(started.complete).toBe(false)
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'importing' })

    capture.release()
    expect(await capture.answer).toBe('it succeeded')

    // It is caught in the end — the last question before the archive is deleted
    // is asked of the deployment itself — but only after the import has been
    // writing into a workspace somebody else was writing into too.
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 120_000))
    expect(said).toMatch(/^import conflict: this deployment holds .* the archive does not carry/)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
  }, 120_000)
})

describe.skipIf(!available)('an import that is past the question', () => {
  it('carries on without asking it again when its place is lost', async () => {
    const d = await freshDestination('sresume', 0)

    // Far enough in that the archive's own objects are in the deployment. From
    // here, "is it empty" has only one answer and it is the wrong question.
    let step = await d.runImport({ importId: ID }, Date.now() - 1)
    for (let round = 0; round < 200 && (await scanAll(d, 'Object')).length < 2; round += 1) {
      step = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    expect(step.complete).toBe(false)
    expect(await workspaceRow(d)).toMatchObject({ transferPhase: 'importing' })
    expect((await scanAll(d, 'Object')).length).toBeGreaterThan(1)

    // The place, gone — a killed invocation, an `aws s3 rm`, anything.
    await d.bytes.send(
      new DeleteObjectCommand({ Bucket: d.bucket, Key: `imports/${ID}/import-progress.json` }),
    )

    // It rebuilds the place from the manifest and replays against what is
    // actually there. What it must not do is ask whether the deployment is
    // empty: it is not, and it is not supposed to be.
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })

    const there = new Set((await scanAll(d, 'Object')).map((row) => String(row.objectId)))
    for (const objectId of archived()) expect(there.has(objectId), objectPath(objectId)).toBe(true)
  }, 180_000)
})
