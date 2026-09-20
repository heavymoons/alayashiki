import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { TRANSFER_KINDS, TRANSFER_PHASES } from '../../shared/constants'
import { TRANSFER_LEASE_MS } from '../../shared/constants'
import {
  TRANSFER_RELEASE,
  TRANSFER_START,
  TRANSFER_STEPS,
  acquireTransferHold,
  advanceTransferHold,
  heldTransfer,
  releaseTransferHold,
  standDownTransferLease,
  transferLease,
  transferLeaseUntil,
  releaseUnstartedImport,
} from './transfer'
import type { TransferStep } from './transfer'

/**
 * What the transfer hold's commands are allowed to be.
 *
 * The conditions are the whole of the guarantee — a hold taken without
 * `attribute_not_exists(transferId)` is two transfers at once, and a phase moved
 * without its expected phase is a restart that skips the step that deletes the
 * archive — so they are asserted as strings rather than trusted to a round trip
 * that would pass with a weaker condition just as well.
 */
const previous = process.env.WORKSPACE_TABLE

beforeEach(() => {
  process.env.WORKSPACE_TABLE = 'Workspace-test'
})

afterEach(() => {
  if (previous === undefined) delete process.env.WORKSPACE_TABLE
  else process.env.WORKSPACE_TABLE = previous
})

describe('taking a hold', () => {
  it('sets every attribute, lease included, only when nobody holds it', () => {
    const command = acquireTransferHold({
      kind: 'export',
      transferId: 'x1',
      since: '2026-09-17T00:00:00.000Z',
      leaseUntil: '2026-09-17T00:20:00.000Z',
      leaseOwner: 'invocation-1',
    })
    expect(command.TableName).toBe('Workspace-test')
    expect(command.Key).toEqual({ workspaceId: 'ws-default' })
    expect(command.UpdateExpression).toBe(
      'SET transferKind = :kind, transferId = :id, transferSince = :since, transferPhase = :phase,' +
        ' transferLeaseUntil = :lease, transferLeaseOwner = :owner',
    )
    expect(command.ConditionExpression).toContain('attribute_not_exists(transferId)')
    // An update creates what is not there; a hold on a workspace that was never
    // bootstrapped would be a row with nothing else in it.
    expect(command.ConditionExpression).toContain('attribute_exists(workspaceId)')
    expect(command.ExpressionAttributeValues).toEqual({
      ':kind': 'export',
      ':id': 'x1',
      ':since': '2026-09-17T00:00:00.000Z',
      ':phase': 'exporting',
      ':lease': '2026-09-17T00:20:00.000Z',
      ':owner': 'invocation-1',
    })
  })

  it('starts each kind in its own first phase, and nowhere else', () => {
    expect(
      acquireTransferHold({ kind: 'import', transferId: 'i1', since: 't', leaseUntil: 'l', leaseOwner: 'o' })
        .ExpressionAttributeValues?.[':phase'],
      // `settling` rather than `importing`: an import's hold goes up before the
      // deployment has been asked whether it is empty, and the phase is what
      // says that question is still outstanding.
    ).toBe('settling')
    expect(Object.keys(TRANSFER_START).sort()).toEqual([...TRANSFER_KINDS].sort())
  })

  it('refuses a kind that is not one', () => {
    expect(() =>
      acquireTransferHold({ kind: 'backup' as never, transferId: 'x', since: 't', leaseUntil: 'l', leaseOwner: 'o' }),
    ).toThrow(/not a transfer kind/)
  })

  it('refuses an empty id, which the conditions below could never match', () => {
    expect(() =>
      acquireTransferHold({ kind: 'export', transferId: '', since: 't', leaseUntil: 'l', leaseOwner: 'o' }),
    ).toThrow(/transferId/)
  })
})

describe('moving a hold on', () => {
  it('knows exactly the moves the plan names', () => {
    expect(
      Object.values(TRANSFER_STEPS)
        .map((step) => `${step.kind}:${step.from}->${step.to}`)
        .sort(),
    ).toEqual(
      [
        'export:exporting->exported',
        'export:exporting->deleting',
        'export:exported->deleting',
        'import:settling->importing',
        'import:importing->cleanup',
      ].sort(),
    )
  })

  it('leads an import through its phases in one direction and no other', () => {
    const moves = Object.values(TRANSFER_STEPS).filter((step) => step.kind === 'import')
    // Two moves, in a line: nothing rejoins `settling`, and nothing skips it.
    expect(moves.map((step) => `${step.from}->${step.to}`)).toEqual([
      'settling->importing',
      'importing->cleanup',
    ])
    // Nothing rejoins `settling` and nothing skips it: the two assertions that
    // would say so are ones the compiler already refuses to let anyone write,
    // because the literal types of the table have no such member.
    //
    // And neither is a taking-over move, so neither waits a lease out: both are
    // made by the invocation that did the work they conclude.
    expect(moves.every((step) => !step.takesOver)).toBe(true)
  })

  it('leaves an export\'s phases exactly as they were', () => {
    const moves = Object.values(TRANSFER_STEPS)
      .filter((step) => step.kind === 'export')
      .map((step) => `${step.from}->${step.to}:${String(step.takesOver)}`)
    expect(moves.sort()).toEqual(
      ['exporting->exported:false', 'exporting->deleting:true', 'exported->deleting:true'].sort(),
    )
    expect(TRANSFER_START.export).toBe('exporting')
    expect(TRANSFER_RELEASE.export).toBe('deleting')
  })

  it('conditions on the id and on the phase it leaves', () => {
    const command = advanceTransferHold({ transferId: 'x1', step: 'exporting->exported' })
    expect(command.UpdateExpression).toBe('SET transferPhase = :next')
    expect(command.ConditionExpression).toBe('transferId = :id AND transferPhase = :expected')
    expect(command.ExpressionAttributeValues).toEqual({
      ':id': 'x1',
      ':expected': 'exporting',
      ':next': 'exported',
    })
  })

  /**
   * The two moves that take a transfer away from whoever was writing it also
   * wait for that invocation's lease to run out. Without the wait, a `delete`
   * empties the prefix and releases the hold while a copy is still in flight,
   * and those bytes land in a prefix nothing guards — the one copy of the
   * workspace a purge could never find.
   */
  it('waits out the writer, on the moves that take over and on no others', () => {
    const command = advanceTransferHold({ transferId: 'x1', step: 'exported->deleting', now: 'T' })
    expect(command.ConditionExpression).toBe(
      'transferId = :id AND transferPhase = :expected' +
        ' AND (attribute_not_exists(transferLeaseUntil) OR transferLeaseUntil < :now)',
    )
    expect(command.ExpressionAttributeValues).toEqual({
      ':id': 'x1',
      ':expected': 'exported',
      ':next': 'deleting',
      ':now': 'T',
    })
    expect(advanceTransferHold({ transferId: 'x1', step: 'exporting->deleting', now: 'T' }).ConditionExpression).toContain(
      'transferLeaseUntil',
    )
    // And neither move can be built without one, nor the writer's own with one.
    expect(() => advanceTransferHold({ transferId: 'x1', step: 'exporting->deleting' })).toThrow(/lease/)
    expect(() => advanceTransferHold({ transferId: 'x1', step: 'exported->deleting' })).toThrow(/lease/)
    expect(() => advanceTransferHold({ transferId: 'x1', step: 'exporting->exported', now: 'T' })).toThrow(
      /made by the writer itself/,
    )
    expect(() => advanceTransferHold({ transferId: 'i1', step: 'importing->cleanup', now: 'T' })).toThrow(
      /made by the writer itself/,
    )
  })

  it('cannot be asked for a move that is not in the table', () => {
    // Every pair of phases that is not a step: backwards, skipping, across kinds.
    const steps = new Set(Object.keys(TRANSFER_STEPS))
    for (const from of TRANSFER_PHASES) {
      for (const to of TRANSFER_PHASES) {
        const name = `${from}->${to}`
        if (steps.has(name)) continue
        expect(() => advanceTransferHold({ transferId: 'x1', step: name as TransferStep })).toThrow(
          /not a transfer step/,
        )
      }
    }
    // Nor anything inherited that happens to be a property name.
    expect(() => advanceTransferHold({ transferId: 'x1', step: 'toString' as TransferStep })).toThrow(
      /not a transfer step/,
    )
  })
})

describe('letting a hold go', () => {
  it('removes every attribute, from the phase that deletes the archive', () => {
    const command = releaseTransferHold({ kind: 'export', transferId: 'x1' })
    expect(command.UpdateExpression).toBe(
      'REMOVE transferKind, transferId, transferSince, transferPhase, transferLeaseUntil, transferLeaseOwner',
    )
    expect(command.ConditionExpression).toBe('transferId = :id AND transferPhase = :expected')
    expect(command.ExpressionAttributeValues).toEqual({ ':id': 'x1', ':expected': 'deleting' })
    expect(releaseTransferHold({ kind: 'import', transferId: 'i1' }).ExpressionAttributeValues).toEqual({
      ':id': 'i1',
      ':expected': 'cleanup',
    })
  })

  it('has no release from a phase still guarding a partial copy', () => {
    const releasable = Object.values(TRANSFER_RELEASE)
    expect(releasable).not.toContain('exporting')
    expect(releasable).not.toContain('exported')
    expect(releasable).not.toContain('importing')
    expect(releasable).not.toContain('settling')
  })

  it('gives an import back from settling, named apart from the ordinary release', () => {
    const command = releaseUnstartedImport({ transferId: 'i1' })
    // The lease goes with the rest of the hold. Left behind, it would be a
    // stale claim on a workspace nobody holds, and the next transfer's move
    // into `deleting` would wait out somebody else's twenty minutes.
    expect(command.UpdateExpression).toBe(
      'REMOVE transferKind, transferId, transferSince, transferPhase, transferLeaseUntil,' +
        ' transferLeaseOwner',
    )
    expect(command.UpdateExpression).toBe(
      releaseTransferHold({ kind: 'import', transferId: 'i1' }).UpdateExpression,
    )
    expect(command.ConditionExpression).toBe(
      'transferId = :id AND transferKind = :import AND transferPhase = :expected',
    )
    // `settling` is the one phase in which an import has written nothing, so it
    // is the one phase this may answer for.
    expect(command.ExpressionAttributeValues).toEqual({
      ':id': 'i1',
      ':import': 'import',
      ':expected': 'settling',
    })
  })

  it('cannot be turned on an export, whatever phase that export is in', () => {
    // An export's way out is `delete`, which empties the prefix first. This one
    // leaves the archive where it is, so it may only ever answer for an import
    // that wrote nothing.
    const command = releaseUnstartedImport({ transferId: 'x1' })
    expect(command.ExpressionAttributeValues?.[':import']).toBe('import')
    expect(command.ExpressionAttributeValues?.[':expected']).toBe('settling')
  })
})

describe("an invocation's lease on the hold", () => {
  const lease = (over: Partial<Parameters<typeof transferLease>[0]> = {}) =>
    transferLease({ kind: 'export', transferId: 'x1', owner: 'inv-1', until: 'T', now: 'N', ...over })

  it('is conditioned on the phase the work happens in, so a delete that moved it wins', () => {
    const command = lease()
    expect(command.UpdateExpression).toBe('SET transferLeaseUntil = :lease, transferLeaseOwner = :owner')
    expect(command.ConditionExpression).toContain('transferId = :id AND transferPhase = :phase')
    expect(command.ExpressionAttributeValues).toEqual({
      ':id': 'x1',
      ':phase': 'exporting',
      ':lease': 'T',
      ':owner': 'inv-1',
      ':now': 'N',
    })
    expect(lease({ kind: 'import', transferId: 'i1' }).ExpressionAttributeValues?.[':phase']).toBe('settling')
    // And an import may be leased in every phase it has, `settling` included:
    // two invocations waiting out one window would both then decide the
    // deployment is empty.
    for (const phase of ['settling', 'importing', 'cleanup'] as const) {
      expect(
        lease({ kind: 'import', transferId: 'i1', phase }).ExpressionAttributeValues?.[':phase'],
      ).toBe(phase)
    }
    expect(() => lease({ kind: 'export', transferId: 'x1', phase: 'deleting' })).toThrow(
      /does not write in phase deleting/,
    )
    expect(() => lease({ transferId: '' })).toThrow(/transferId/)
    expect(() => lease({ owner: '' })).toThrow(/owner/)
  })

  /**
   * The exclusion the ETag on `progress.json` cannot provide: that one catches
   * the second invocation only after both have written files, by which time the
   * archive holds one invocation's objects under another's manifest.
   */
  it('cannot be taken from an invocation that still holds it', () => {
    expect(lease().ConditionExpression).toBe(
      'transferId = :id AND transferPhase = :phase AND (attribute_not_exists(transferLeaseUntil)' +
        ' OR transferLeaseUntil < :now OR transferLeaseOwner = :owner)',
    )
  })

  it('is handed back on the way out, and only by whoever holds it', () => {
    const command = standDownTransferLease({ transferId: 'x1', owner: 'inv-1' })
    expect(command.UpdateExpression).toBe('REMOVE transferLeaseUntil, transferLeaseOwner')
    expect(command.ConditionExpression).toBe('transferId = :id AND transferLeaseOwner = :owner')
    expect(command.ExpressionAttributeValues).toEqual({ ':id': 'x1', ':owner': 'inv-1' })
  })

  /**
   * Longer than a Lambda can live, which is what lets it be taken once. A lease
   * shorter than an invocation would run out underneath one still writing, and
   * the delete it was meant to hold off would proceed.
   */
  it('outlasts the longest invocation there can be', () => {
    expect(TRANSFER_LEASE_MS).toBeGreaterThan(15 * 60 * 1000)
    const now = new Date('2026-09-19T00:00:00.000Z')
    expect(transferLeaseUntil(now)).toBe(new Date(now.getTime() + TRANSFER_LEASE_MS).toISOString())
  })
})

describe('reading the hold off a refused row', () => {
  it('reads the row as the SDK hands it over from a cancellation, still marshalled', () => {
    expect(
      heldTransfer({
        workspaceId: { S: 'ws-default' },
        treeVersion: { N: '3' },
        transferId: { S: 'x1' },
        transferKind: { S: 'export' },
        transferPhase: { S: 'exported' },
        transferSince: { S: 't' },
        transferLeaseUntil: { S: 'l' },
        transferLeaseOwner: { S: 'inv-1' },
      }),
    ).toEqual({
      transferId: 'x1',
      transferKind: 'export',
      transferPhase: 'exported',
      transferSince: 't',
      transferLeaseUntil: 'l',
      transferLeaseOwner: 'inv-1',
    })
  })

  it('reads the same row unmarshalled, in case a later SDK does that for it', () => {
    expect(
      heldTransfer({ workspaceId: 'ws-default', treeVersion: 3, transferId: 'i1', transferKind: 'import', transferPhase: 'importing' }),
    ).toEqual({ transferId: 'i1', transferKind: 'import', transferPhase: 'importing', transferSince: undefined })
  })

  it('finds no hold on a row without one, or on no row at all', () => {
    expect(heldTransfer({ workspaceId: { S: 'ws-default' }, treeVersion: { N: '4' } })).toBeUndefined()
    expect(heldTransfer({ workspaceId: 'ws-default', treeVersion: 4 })).toBeUndefined()
    expect(heldTransfer(undefined)).toBeUndefined()
    expect(heldTransfer('transferId')).toBeUndefined()
  })
})
