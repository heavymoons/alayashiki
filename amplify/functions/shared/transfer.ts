/**
 * The transfer hold on the `Workspace` row: taking it, moving it on, letting it go.
 *
 * An export or an import leaves a copy of the workspace's content in the bucket,
 * under a prefix neither the purge worker nor the sweep looks at. So for as long
 * as that copy is there, no purge may start — and "no purge may start" has to be
 * a condition inside the purge's own transaction, on a row the transfer also
 * conditions on, or it is a check with a window beside it. That row is
 * `Workspace`: see the note on `transferKind` in `amplify/data/resource.ts`.
 *
 * Everything here builds a command and sends nothing. The Lambdas that move a
 * transfer along decide when; this decides what each move is allowed to be,
 * once, so that a phase cannot be skipped or run backwards by a caller that
 * assembled its own `UpdateExpression`.
 */
import type { UpdateCommandInput } from '@aws-sdk/lib-dynamodb'

import { TRANSFER_LEASE_MS, WORKSPACE_ID } from '../../shared/constants'
import type { TransferKind, TransferPhase } from '../../shared/constants'

const workspaceTable = (): string => {
  const name = process.env.WORKSPACE_TABLE
  if (!name) throw new Error('WORKSPACE_TABLE is not set')
  return name
}

/** The phase a hold is taken in. A transfer cannot begin anywhere else. */
export const TRANSFER_START = {
  export: 'exporting',
  import: 'importing',
} as const satisfies Record<TransferKind, TransferPhase>

/**
 * Every move between phases that exists, and no other.
 *
 * An export is aborted from `exporting` or deleted from `exported`, and either
 * way passes through `deleting`, where a restart may carry on even with the
 * archive already gone. An import has no abort — a half-imported deployment is
 * rebuilt rather than released — so its only move is into `cleanup`, once every
 * step has been confirmed.
 */
export const TRANSFER_STEPS = {
  'exporting->exported': { kind: 'export', from: 'exporting', to: 'exported', takesOver: false },
  'exporting->deleting': { kind: 'export', from: 'exporting', to: 'deleting', takesOver: true },
  'exported->deleting': { kind: 'export', from: 'exported', to: 'deleting', takesOver: true },
  'importing->cleanup': { kind: 'import', from: 'importing', to: 'cleanup', takesOver: false },
} as const satisfies Record<
  string,
  {
    kind: TransferKind
    from: TransferPhase
    to: TransferPhase
    /**
     * Whether this move takes the transfer away from whoever was writing it.
     *
     * The two moves into `deleting` do: they are the `delete` invocation saying
     * that the archive is going, and after them the hold can be released. Those
     * are the ones that have to wait for an invocation's lease to run out. The
     * other two are made by the invocation that has just finished the work
     * itself, holding its own lease, so requiring the lease to be idle there
     * would refuse the writer its own last step.
     */
    takesOver: boolean
  }
>

export type TransferStep = keyof typeof TRANSFER_STEPS

/**
 * The only phase a hold may be released from.
 *
 * Released once the archive is confirmed gone, and only then: an `exporting` or
 * `importing` hold whose archive has vanished is still guarding a partial copy
 * or a partial restore, and a release from there is the thing this refuses to
 * build.
 */
export const TRANSFER_RELEASE = {
  export: 'deleting',
  import: 'cleanup',
} as const satisfies Record<TransferKind, TransferPhase>

const known = <T extends object>(table: T, key: string, what: string): T[keyof T] => {
  // The types already refuse anything else; this is for a caller that cast its
  // way past them, which is how a phase gets skipped in practice.
  if (!Object.prototype.hasOwnProperty.call(table, key)) {
    throw new Error(`not a transfer ${what}: ${key}`)
  }
  return table[key as keyof T]
}

/**
 * Takes the hold, if nobody has it.
 *
 * `attribute_not_exists(transferId)` is the whole of the serialisation with
 * purge: a purge that committed first is visible to whatever the transfer reads
 * next, and a purge that comes after fails its own condition on this attribute.
 */
export const acquireTransferHold = (args: {
  kind: TransferKind
  transferId: string
  since: string
  /** When this invocation stops claiming the right to write. See `transferLease`. */
  leaseUntil: string
}): UpdateCommandInput => {
  const phase = known(TRANSFER_START, args.kind, 'kind')
  if (!args.transferId) throw new Error('a transfer hold needs a transferId')
  return {
    TableName: workspaceTable(),
    Key: { workspaceId: WORKSPACE_ID },
    // The lease goes on in the same update as the hold, because the invocation
    // that takes a hold writes immediately afterwards: a hold taken now and
    // leased a moment later has the same window between them that the lease
    // exists to close.
    UpdateExpression:
      'SET transferKind = :kind, transferId = :id, transferSince = :since, transferPhase = :phase,' +
      ' transferLeaseUntil = :lease',
    ConditionExpression: 'attribute_exists(workspaceId) AND attribute_not_exists(transferId)',
    ExpressionAttributeValues: {
      ':kind': args.kind,
      ':id': args.transferId,
      ':since': args.since,
      ':phase': phase,
      ':lease': args.leaseUntil,
    },
  }
}

/** When a lease taken at this moment runs out. */
export const transferLeaseUntil = (now: Date): string =>
  new Date(now.getTime() + TRANSFER_LEASE_MS).toISOString()

/**
 * An invocation's claim to be the one writing this transfer's archive.
 *
 * Taken before the first write of every invocation that carries a transfer on,
 * and conditioned on the phase the work happens in — so an invocation that
 * arrives after a `delete` has moved the phase fails here, **before it has
 * written anything**, rather than landing bytes in a prefix that is being
 * emptied.
 *
 * That is the whole of the serialisation, and it works because both sides are
 * conditional updates of the same `Workspace` row: if the writer's lease lands
 * first, the delete's move into `deleting` fails its own `transferLeaseUntil`
 * condition and refuses; if the delete's move lands first, this fails its phase
 * condition. One of the two always loses, and neither loses after the fact.
 *
 * It is not renewed. `TRANSFER_LEASE_MS` is longer than an invocation can live,
 * so one lease covers everything this invocation could still be doing.
 */
export const transferLease = (args: {
  kind: TransferKind
  transferId: string
  until: string
}): UpdateCommandInput => {
  const phase = known(TRANSFER_START, args.kind, 'kind')
  if (!args.transferId) throw new Error('a transfer lease needs a transferId')
  return {
    TableName: workspaceTable(),
    Key: { workspaceId: WORKSPACE_ID },
    UpdateExpression: 'SET transferLeaseUntil = :lease',
    ConditionExpression: 'transferId = :id AND transferPhase = :phase',
    ExpressionAttributeValues: { ':id': args.transferId, ':phase': phase, ':lease': args.until },
  }
}

/**
 * Moves a held transfer from one phase to the next.
 *
 * Conditioned on the id and on the phase it is leaving, so a second invocation
 * of the same transfer that already moved on, or an invocation of a different
 * transfer, fails rather than writing over it.
 */
export const advanceTransferHold = (args: {
  transferId: string
  step: TransferStep
  /**
   * Now, for a move that takes the transfer over: it may only be made once no
   * invocation's lease is still running. Required for those moves and refused
   * for the others, so that neither can be got wrong by a caller.
   */
  now?: string
}): UpdateCommandInput => {
  const step = known(TRANSFER_STEPS, args.step, 'step')
  if (step.takesOver && !args.now) throw new Error(`${args.step} has to wait out the writer's lease`)
  if (!step.takesOver && args.now) throw new Error(`${args.step} is made by the writer itself`)
  return {
    TableName: workspaceTable(),
    Key: { workspaceId: WORKSPACE_ID },
    UpdateExpression: 'SET transferPhase = :next',
    ConditionExpression:
      'transferId = :id AND transferPhase = :expected' +
      // An invocation still inside a write holds this, and taking the archive
      // out from under it would leave whatever it writes next unheld.
      (step.takesOver
        ? ' AND (attribute_not_exists(transferLeaseUntil) OR transferLeaseUntil < :now)'
        : ''),
    ExpressionAttributeValues: {
      ':id': args.transferId,
      ':expected': step.from,
      ':next': step.to,
      ...(step.takesOver ? { ':now': args.now } : {}),
    },
  }
}

/** Lets the hold go, from the one phase that means the archive is being taken out. */
export const releaseTransferHold = (args: {
  kind: TransferKind
  transferId: string
}): UpdateCommandInput => {
  const expected = known(TRANSFER_RELEASE, args.kind, 'kind')
  return {
    TableName: workspaceTable(),
    Key: { workspaceId: WORKSPACE_ID },
    UpdateExpression:
      'REMOVE transferKind, transferId, transferSince, transferPhase, transferLeaseUntil',
    ConditionExpression: 'transferId = :id AND transferPhase = :expected',
    ExpressionAttributeValues: { ':id': args.transferId, ':expected': expected },
  }
}

export type HeldTransfer = {
  transferId: string
  transferKind?: string
  transferPhase?: string
  transferSince?: string
  transferLeaseUntil?: string
}

/**
 * The hold a `Workspace` row carries, read from wherever the row came from.
 *
 * Built for `CancellationReasons[i].Item`, which is the row as it stood when a
 * condition failed. The Document Client does not unmarshall an error's
 * contents — against SDK 3.1120 it arrives as `{ transferId: { S: '…' } }` — but
 * a future version might, so both shapes are read rather than betting on one.
 */
export const heldTransfer = (item: unknown): HeldTransfer | undefined => {
  if (!item || typeof item !== 'object') return undefined
  const row = item as Record<string, unknown>
  const text = (name: string): string | undefined => {
    const value = row[name]
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && typeof (value as { S?: unknown }).S === 'string') {
      return (value as { S: string }).S
    }
    return undefined
  }
  const transferId = text('transferId')
  if (!transferId) return undefined
  return {
    transferId,
    transferKind: text('transferKind'),
    transferPhase: text('transferPhase'),
    transferSince: text('transferSince'),
    transferLeaseUntil: text('transferLeaseUntil'),
  }
}
