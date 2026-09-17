import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { TRANSFER_KINDS, TRANSFER_PHASES } from '../../shared/constants'
import {
  TRANSFER_RELEASE,
  TRANSFER_START,
  TRANSFER_STEPS,
  acquireTransferHold,
  advanceTransferHold,
  heldTransfer,
  releaseTransferHold,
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
  it('sets all four attributes, only when nobody holds it', () => {
    const command = acquireTransferHold({ kind: 'export', transferId: 'x1', since: '2026-09-17T00:00:00.000Z' })
    expect(command.TableName).toBe('Workspace-test')
    expect(command.Key).toEqual({ workspaceId: 'ws-default' })
    expect(command.UpdateExpression).toBe(
      'SET transferKind = :kind, transferId = :id, transferSince = :since, transferPhase = :phase',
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
    })
  })

  it('starts each kind in its own first phase, and nowhere else', () => {
    expect(acquireTransferHold({ kind: 'import', transferId: 'i1', since: 't' }).ExpressionAttributeValues?.[':phase']).toBe(
      'importing',
    )
    expect(Object.keys(TRANSFER_START).sort()).toEqual([...TRANSFER_KINDS].sort())
  })

  it('refuses a kind that is not one', () => {
    expect(() =>
      acquireTransferHold({ kind: 'backup' as never, transferId: 'x', since: 't' }),
    ).toThrow(/not a transfer kind/)
  })

  it('refuses an empty id, which the conditions below could never match', () => {
    expect(() => acquireTransferHold({ kind: 'export', transferId: '', since: 't' })).toThrow(/transferId/)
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
        'import:importing->cleanup',
      ].sort(),
    )
  })

  it('conditions on the id and on the phase it leaves', () => {
    const command = advanceTransferHold({ transferId: 'x1', step: 'exported->deleting' })
    expect(command.UpdateExpression).toBe('SET transferPhase = :next')
    expect(command.ConditionExpression).toBe('transferId = :id AND transferPhase = :expected')
    expect(command.ExpressionAttributeValues).toEqual({
      ':id': 'x1',
      ':expected': 'exported',
      ':next': 'deleting',
    })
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
  it('removes all four, from the phase that deletes the archive', () => {
    const command = releaseTransferHold({ kind: 'export', transferId: 'x1' })
    expect(command.UpdateExpression).toBe('REMOVE transferKind, transferId, transferSince, transferPhase')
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
      }),
    ).toEqual({ transferId: 'x1', transferKind: 'export', transferPhase: 'exported', transferSince: 't' })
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
