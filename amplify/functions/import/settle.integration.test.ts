import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MAX_TRANSACT_ACTIONS, captureMaxItems } from '../../shared/constants'
import { localAvailable } from '../../testing/local'
import type { DdbEvent } from '../../testing/ddb'
import {
  archiveOf,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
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
 * not landed — which is why checking again, however late, was not enough.
 *
 * What is left is time. A writing Lambda gets `WRITE_REQUEST_TIMEOUT_SECONDS`
 * and no more, so after twice that nothing that was in flight still is. This is
 * the one suite that spends real seconds, because the thing under test *is* the
 * wait: everything else sets the window to zero.
 *
 * The ordering below is the one the review reproduced, held open on purpose: a
 * `capture` at the ceiling passes the door, is frozen before its transaction,
 * the import takes the hold and begins to settle, and the capture is let go
 * while it is still settling. The import's own question comes after the wait,
 * so it is asked of a deployment the capture has already landed in.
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
  /** How many actions that transaction turned out to be, for the assertion below. */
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

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('ssrc', 'member-source', { backfillSettled: true })
  await note(source, 'plain', 'hello', ['topic:settle'])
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
  it('lands before the import looks, and the import refuses', async () => {
    const d = await freshDestination('swait', SETTLE_MS)
    const capture = frozenCapture(d)
    await capture.atTheDoor
    // The transaction fills the hundred exactly, so there is no action left for
    // a fence and this is the case that depends on the wait. If this ever stops
    // being true the write would be fenced and this test would pass for a
    // reason it is not about.
    expect(capture.actionsSent()).toBe(MAX_TRANSACT_ACTIONS)

    // The import begins. It takes the hold and then waits, so nothing it will
    // decide on has been read yet.
    const importing = failureOf(d.runImport({ importId: ID }, Date.now() + 120_000))

    // Let the capture go, well inside the window. In production this is the
    // request finishing on its own; here it is the same moment, arranged.
    await new Promise((resolve) => setTimeout(resolve, 300))
    capture.release()
    expect(await capture.answer).toBe('it succeeded')

    // And the import's question, asked after the wait, is asked of a deployment
    // that capture is in.
    const said = await importing
    expect(said).toMatch(/^import refused: this deployment is not empty/)

    // Nothing of the import was written, and it gave the hold back: this is a
    // refusal to start, not a half-restored deployment.
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await scanAll(d, 'ObjectRevision')).toHaveLength(captureMaxItems(1))
    expect(await scanAll(d, 'ObjectBlob')).toEqual([])
  }, 120_000)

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
