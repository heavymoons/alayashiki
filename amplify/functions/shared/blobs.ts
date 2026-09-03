/**
 * The rows that name bytes, and the two writes that move one.
 *
 * Every writer follows the same order: reserve, then put, then go live in the
 * transaction that makes the bytes matter. It is written once here because the
 * order *is* the guarantee — a writer that reserved in its own way, or skipped
 * it, would leave versions in a versioned bucket that nothing can name, and
 * nobody would find out until something had to delete them.
 */
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import { RESERVATION_MS, WORKSPACE_ID } from '../../shared/constants'
import { blobExpiryPk, blobStatePk, workspaceObjectId } from '../../shared/keys'

type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

const blobTable = (): string => {
  const name = process.env.OBJECT_BLOB_TABLE
  if (!name) throw new Error('OBJECT_BLOB_TABLE is not set')
  return name
}

/** When a reservation taken now stops protecting its key. */
export const reservedUntil = (now: Date): string =>
  new Date(now.getTime() + RESERVATION_MS).toISOString()

type Reservation = {
  objectId: string
  /** The exact key the bytes will be written under. */
  s3Key: string
  artifactId?: string
  revisionId?: string
  now: Date
}

/**
 * The row that has to exist before the bytes do.
 *
 * `attribute_not_exists` rather than a blind overwrite: every key a writer
 * reserves carries a fresh id, so a collision is a bug worth failing on and
 * never something to retry through. Overwriting would also reset a window
 * somebody else is relying on.
 */
export const blobReservation = (
  args: Reservation,
): { TableName: string; Item: Record<string, unknown>; ConditionExpression: string } => ({
  TableName: blobTable(),
  Item: {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
    s3Key: args.s3Key,
    workspaceId: WORKSPACE_ID,
    objectId: args.objectId,
    artifactId: args.artifactId,
    revisionId: args.revisionId,
    state: 'reserved',
    reservedUntil: reservedUntil(args.now),
    blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved'),
    createdAt: args.now.toISOString(),
    __typename: 'ObjectBlob',
  },
  ConditionExpression: 'attribute_not_exists(s3Key)',
})

/** The same reservation, as one action of a larger transaction. */
export const reserveBlob = (args: Reservation): Action => ({ Put: blobReservation(args) })

/**
 * The action that turns a reservation into bytes history names.
 *
 * Both conditions carry weight. Still `reserved` is what stops collection and
 * commitment from both winning: a collector claims a lapsed row by moving it to
 * `reaping`, and this fails against that. Still inside the window is the other
 * half — past it the collector is entitled to the key, so a writer arriving
 * late must not be able to say those bytes are live.
 *
 * The reservation's index keys go with the change. What is settled is not the
 * collector's work, and leaving it in that work list would make every sweep
 * read it again.
 *
 * Bytes that expire join a second work list on their way through, because going
 * live is when their clock starts. Permanent bytes are given no deadline and no
 * key, which keeps them out of that list rather than merely unselected by it —
 * the difference between a sweep that cannot take them and one that is trusted
 * not to.
 */
export const blobLive = (
  objectId: string,
  s3Key: string,
  now: string,
  expiresAt?: string,
): Action => ({
  Update: {
    TableName: blobTable(),
    Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
    UpdateExpression:
      'SET #state = :live' +
      (expiresAt ? ', expiresAt = :expiresAt, blobExpiryPk = :expiryPk' : '') +
      ' REMOVE blobStatePk, reservedUntil',
    ConditionExpression: '#state = :reserved AND reservedUntil > :now',
    ExpressionAttributeNames: { '#state': 'state' },
    ExpressionAttributeValues: {
      ':live': 'live',
      ':reserved': 'reserved',
      ':now': now,
      ...(expiresAt ? { ':expiresAt': expiresAt, ':expiryPk': blobExpiryPk(WORKSPACE_ID) } : {}),
    },
  },
})
