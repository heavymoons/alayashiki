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
import type { TransactWriteCommandInput, UpdateCommandInput } from '@aws-sdk/lib-dynamodb'

import { TRANSFER_LEASE_MS, WORKSPACE_ID } from '../../shared/constants'
import type { TransferKind, TransferPhase } from '../../shared/constants'

const workspaceTable = (): string => {
  const name = process.env.WORKSPACE_TABLE
  if (!name) throw new Error('WORKSPACE_TABLE is not set')
  return name
}

/**
 * The phase a hold is taken in. A transfer cannot begin anywhere else.
 *
 * An import begins in `settling` rather than in `importing`, and that is the
 * difference between "the deployment has not been asked whether it is empty
 * yet" and "the restore began". Both look the same in the bucket — no place
 * saved — and they need opposite answers on a restart: the first has to wait
 * and ask, the second has to carry on without asking, because by then the
 * archive's own objects are in there.
 */
export const TRANSFER_START = {
  export: 'exporting',
  import: 'settling',
} as const satisfies Record<TransferKind, TransferPhase>

/**
 * The phases in which one invocation of a transfer may hold the lease.
 *
 * An export writes only while `exporting`: `deleting` is the taking-over side,
 * which waits a lease out rather than holding one.
 *
 * All three of an import's are here. `importing` and `cleanup` write — rows and
 * bytes, then the deletion of its own archive — and two invocations emptying
 * one prefix at once is the race the lease exists to stop. `settling` writes
 * nothing at all, and is leased anyway: two invocations waiting out the same
 * window would both then ask whether the deployment is empty and both move it
 * on, and the lease is what makes that one invocation's job rather than a race
 * that happens to come out right.
 */
export const TRANSFER_WRITING_PHASES = {
  export: ['exporting'],
  import: ['settling', 'importing', 'cleanup'],
} as const satisfies Record<TransferKind, readonly TransferPhase[]>

/**
 * Every move between phases that exists, and no other.
 *
 * An export is aborted from `exporting` or deleted from `exported`, and either
 * way passes through `deleting`, where a restart may carry on even with the
 * archive already gone.
 *
 * An import moves twice and has no abort — a half-imported deployment is rebuilt
 * rather than released. `settling->importing` is the one that matters most: it
 * is made only by an invocation that has waited the window out *and* found the
 * deployment empty, so being past it is the proof that the question was asked
 * and answered. Nothing after it asks again, because by then the archive's own
 * objects are there to find. `importing->cleanup` is made once every step is
 * confirmed.
 */
export const TRANSFER_STEPS = {
  'exporting->exported': { kind: 'export', from: 'exporting', to: 'exported', takesOver: false },
  'exporting->deleting': { kind: 'export', from: 'exporting', to: 'deleting', takesOver: true },
  'exported->deleting': { kind: 'export', from: 'exported', to: 'deleting', takesOver: true },
  'settling->importing': { kind: 'import', from: 'settling', to: 'importing', takesOver: false },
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
  /** Which invocation is claiming it. See `transferLease`. */
  leaseOwner: string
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
      ' transferLeaseUntil = :lease, transferLeaseOwner = :owner',
    ConditionExpression: 'attribute_exists(workspaceId) AND attribute_not_exists(transferId)',
    ExpressionAttributeValues: {
      ':kind': args.kind,
      ':id': args.transferId,
      ':since': args.since,
      ':phase': phase,
      ':lease': args.leaseUntil,
      ':owner': args.leaseOwner,
    },
  }
}

/** When a lease taken at this moment runs out. */
export const transferLeaseUntil = (now: Date): string =>
  new Date(now.getTime() + TRANSFER_LEASE_MS).toISOString()

/**
 * One invocation's claim to be the one writing this transfer's archive.
 *
 * Taken before the first write of every invocation that carries a transfer on,
 * and it is **exclusive**: an invocation of the same transfer that is still
 * inside its own lease keeps everybody else out, itself included on a second
 * attempt, until it hands the lease back or the lease runs out.
 *
 * Both halves of that matter, and the second is why the owner exists. The phase
 * alone would let two invocations of one `exportId` — a retry beside the
 * original, a person invoking twice — both take the lease and write. The ETag
 * on `progress.json` makes one of them lose, but only *after* both have written
 * object files and bytes: the loser can have overwritten an object the winner
 * had already hashed into its manifest, and the archive then fails its own
 * verification while the export reports success.
 *
 * Conditioned on the phase the work happens in as well, so an invocation that
 * arrives after a `delete` has moved the phase fails here, **before it has
 * written anything**, rather than landing bytes in a prefix that is being
 * emptied.
 *
 * All of it works because every side is a conditional update of the same
 * `Workspace` row: whichever lands first, the others see it and lose, and
 * nobody loses after the fact.
 *
 * It is not renewed. `TRANSFER_LEASE_MS` is longer than an invocation can live,
 * so one lease covers everything this invocation could still be doing — and an
 * invocation that returns at all gives it back with `standDownTransferLease`,
 * so only one that was killed leaves anybody waiting.
 */
export const transferLease = (args: {
  kind: TransferKind
  transferId: string
  owner: string
  until: string
  now: string
  /**
   * Which of the kind's writing phases this invocation is in. The kind's first
   * phase when it is not said, which is every export and an import that is
   * still taking the archive in.
   */
  phase?: TransferPhase
}): UpdateCommandInput => {
  const writing: readonly TransferPhase[] = known(TRANSFER_WRITING_PHASES, args.kind, 'kind')
  const phase = args.phase ?? known(TRANSFER_START, args.kind, 'kind')
  if (!writing.includes(phase)) {
    throw new Error(`a ${args.kind} does not write in phase ${phase}, so it takes no lease there`)
  }
  if (!args.transferId) throw new Error('a transfer lease needs a transferId')
  if (!args.owner) throw new Error('a transfer lease needs an owner')
  return {
    TableName: workspaceTable(),
    Key: { workspaceId: WORKSPACE_ID },
    UpdateExpression: 'SET transferLeaseUntil = :lease, transferLeaseOwner = :owner',
    ConditionExpression:
      'transferId = :id AND transferPhase = :phase AND (attribute_not_exists(transferLeaseUntil)' +
      ' OR transferLeaseUntil < :now OR transferLeaseOwner = :owner)',
    ExpressionAttributeValues: {
      ':id': args.transferId,
      ':phase': phase,
      ':lease': args.until,
      ':owner': args.owner,
      ':now': args.now,
    },
  }
}

/**
 * Hands the lease back, so that the next invocation need not wait it out.
 *
 * Done on every way out of an invocation that took one — finished, out of
 * budget, refused, or failed — because the lease is long on purpose: it has to
 * cover an invocation that was killed without warning, and a killed one is the
 * only case anybody should have to wait twenty minutes for.
 *
 * Conditioned on the owner, so an invocation whose lease had already run out
 * and been taken by somebody else cannot take that somebody's claim away on its
 * way out of the door.
 */
export const standDownTransferLease = (args: {
  transferId: string
  owner: string
}): UpdateCommandInput => ({
  TableName: workspaceTable(),
  Key: { workspaceId: WORKSPACE_ID },
  UpdateExpression: 'REMOVE transferLeaseUntil, transferLeaseOwner',
  ConditionExpression: 'transferId = :id AND transferLeaseOwner = :owner',
  ExpressionAttributeValues: { ':id': args.transferId, ':owner': args.owner },
})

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
      'REMOVE transferKind, transferId, transferSince, transferPhase, transferLeaseUntil,' +
      ' transferLeaseOwner',
    ConditionExpression: 'transferId = :id AND transferPhase = :expected',
    ExpressionAttributeValues: { ':id': args.transferId, ':expected': expected },
  }
}

/**
 * Gives back an import hold that has not written anything yet.
 *
 * The release above insists on `cleanup`, and that is right for every import
 * that started: `cleanup` means "the archive is being taken out of the bucket",
 * and reaching it is the proof that everything was written. But an import is
 * refused *after* the hold is taken — the deployment has to be read again once
 * nobody else can write to it — and the only way out through `cleanup` would be
 * to delete the archive the owner just uploaded. Refusing to start is not a
 * reason to destroy somebody's backup.
 *
 * So this is the one release from `settling`, and `settling` is exactly the
 * phase in which nothing has been written: an import leaves it only by finding
 * the deployment empty, and everything it writes comes after. The phase is the
 * whole condition — there is no fact left for the caller to owe.
 */
export const releaseUnstartedImport = (args: { transferId: string }): UpdateCommandInput => ({
  TableName: workspaceTable(),
  Key: { workspaceId: WORKSPACE_ID },
  UpdateExpression:
    'REMOVE transferKind, transferId, transferSince, transferPhase, transferLeaseUntil,' +
    ' transferLeaseOwner',
  ConditionExpression: 'transferId = :id AND transferKind = :import AND transferPhase = :expected',
  ExpressionAttributeValues: {
    ':id': args.transferId,
    ':import': 'import',
    ':expected': TRANSFER_START.import,
  },
})

export type HeldTransfer = {
  transferId: string
  transferKind?: string
  transferPhase?: string
  transferSince?: string
  transferLeaseUntil?: string
  transferLeaseOwner?: string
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
    transferLeaseOwner: text('transferLeaseOwner'),
  }
}

// ---------------------------------------------------------------------------
// The fence an ordinary write carries while an import is running
// ---------------------------------------------------------------------------

/**
 * The condition every ordinary write is held to while an import is restoring
 * this deployment.
 *
 * An import may only run into a deployment that is empty, and it checks that
 * twice — once before it takes the hold and once after. Neither check is worth
 * anything on its own: between the second one and the moment the import
 * finishes, a person or an agent can write a note, and that note is in no
 * archive. The import would then delete the archive, release the hold and
 * report a workspace restored that has something in it nobody exported.
 *
 * So the condition is stated where it has to be — inside the writing
 * transaction, on the row the import conditions on too. Whichever commits
 * first, the other sees it, and neither loses after the fact.
 *
 * **Only an import's hold.** An export does not stop writes and never has: it
 * reads each object whole, and the archive's snapshot boundary is per object by
 * design. So this asks whether the hold is an *import's* rather than whether
 * there is one, and `transferKind <> :importKind` on a row with no hold at all
 * is false — which is why the first half of the disjunction is there.
 */
export const NOT_IMPORTING = 'attribute_not_exists(transferId) OR transferKind <> :importKind'

export const NOT_IMPORTING_VALUES: Record<string, string> = { ':importKind': 'import' }

type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

const tableOfAction = (action: Action): string | undefined =>
  (Object.values(action)[0] as { TableName?: string } | undefined)?.TableName

/**
 * A transaction with the fence on it, and where in it the fence ended up.
 *
 * Appended rather than prepended, because several of these transactions are
 * read by position — `writeRevision` leads with its guards and `cancelledGuard`
 * counts from zero — and moving everything down by one would make every one of
 * those readings point at the wrong action.
 *
 * A transaction that already names the `Workspace` row is left alone and its
 * own action's index is answered instead. One transaction may not name one item
 * twice, so those carry the condition inside the action they already have —
 * `treeVersionCas` does exactly that — and the caller tells the two reasons
 * that action can fail apart by the row that comes back with the refusal.
 */
export const fenceForImport = (items: readonly Action[]): { items: Action[]; at: number } => {
  const named = items.findIndex((action) => tableOfAction(action) === workspaceTable())
  if (named >= 0) return { items: [...items], at: named }
  return {
    items: [
      ...items,
      {
        ConditionCheck: {
          TableName: workspaceTable(),
          Key: { workspaceId: WORKSPACE_ID },
          ConditionExpression: NOT_IMPORTING,
          ExpressionAttributeValues: { ...NOT_IMPORTING_VALUES },
          // The row as it stood when the condition failed, so the refusal can
          // name the import to wait for without reading again.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    ],
    at: items.length,
  }
}

/**
 * The import this write ran into, if that is why it was refused.
 *
 * Positional, like every other reading of `CancellationReasons`: the index is
 * where the `Workspace` action ended up, and the item beside it is the row the
 * condition saw. A row carrying an export's hold, or none at all, means the
 * action failed for its own reason — a tree that moved — so this answers with
 * nothing and the caller's own sentence is the one that gets said.
 */
export const refusedByImport = (error: unknown, at: number): HeldTransfer | undefined => {
  if (at < 0 || !(error instanceof Error) || error.name !== 'TransactionCanceledException') {
    return undefined
  }
  const reasons =
    (error as { CancellationReasons?: { Code?: string; Item?: unknown }[] }).CancellationReasons ??
    []
  const reason = reasons[at]
  if (reason?.Code !== 'ConditionalCheckFailed') return undefined
  const held = heldTransfer(reason.Item)
  return held?.transferKind === 'import' ? held : undefined
}

/** What a writer is told while an import has the workspace, and what to do about it. */
export const importInProgressMessage = (held: HeldTransfer): string =>
  `an import is restoring this workspace: import ${held.transferId} is in phase` +
  ` ${held.transferPhase ?? 'unknown'}, and nothing may be written until it has finished — anything` +
  ' written now would be in no archive, and would still be here when the import reported a restored' +
  ` workspace. Invoke import-workspace with { "importId": "${held.transferId}" } until it answers` +
  ' complete: true'
