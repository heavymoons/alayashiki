/**
 * What an import is allowed to conclude from a row that is already there.
 *
 * An import has no journal. Every key it writes is derived from an id the
 * archive carries — `objectId`, `revisionId`, `artifactId` — and the deployment
 * it writes into was empty and is held, so nobody else mints those keys. That
 * is what makes the deployment's own state readable as a record of how far this
 * import got: a row that is exactly what this import would have written is a row
 * this import wrote.
 *
 * "Exactly" is the whole of it, and it is why the judgement lives here rather
 * than at each of the five places that needs it. A comparison that let one field
 * slide — an `artifactId` on the blob row, an `expiresAt` on ephemeral bytes,
 * the actor a revision was rewritten to — would turn somebody else's row into
 * "already done" and carry on past it. So the rule is: match every field this
 * import manages, or stop.
 *
 * Nothing here talks to anything. The Lambda reads the row, builds what it
 * would have written, and asks this what that pair means.
 */

import { ROOT_OBJECT_ID } from '../../shared/constants'

/** A field whose presence is known and whose value cannot be derived from the archive. */
export const PRESENT = Symbol('present')

/** What an expected row says about one field: a value, `PRESENT`, or absent. */
export type Expected = Record<string, unknown>

export type RowMatch =
  | { match: 'absent' }
  | { match: 'same' }
  | { match: 'different'; differences: string[] }

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((value, at) => same(value, b[at]))
  }
  if (a && b && typeof a === 'object') {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    return [...keys].every((key) => same(left[key], right[key]))
  }
  // Numbers come back from DynamoDB as numbers and go in as numbers, but a
  // `childCount` of 1 and of '1' are not the same claim, so no coercion here.
  return false
}

const show = (value: unknown): string =>
  value === undefined ? 'absent' : value === PRESENT ? 'present' : JSON.stringify(value)

/**
 * Whether a row is the one an import would have written, field by field.
 *
 * A field the expectation leaves `undefined` has to be **absent** from the row,
 * not merely different: `expiresAt` on permanent bytes and `reservedUntil` on a
 * live blob are exactly the fields a wrong row carries and a right one does not.
 */
export const matchRow = (expected: Expected, actual: Record<string, unknown> | undefined): RowMatch => {
  if (actual === undefined) return { match: 'absent' }
  const differences: string[] = []
  for (const key of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const want = expected[key]
    const has = actual[key]
    if (want === PRESENT) {
      if (has === undefined) differences.push(`${key}: expected present, is absent`)
      continue
    }
    if (!same(want, has)) differences.push(`${key}: expected ${show(want)}, is ${show(has)}`)
  }
  return differences.length === 0 ? { match: 'same' } : { match: 'different', differences }
}

// ---------------------------------------------------------------------------
// The steps, as the plan's table has them
// ---------------------------------------------------------------------------

export type RowStep = { do: 'write' } | { do: 'done' } | { do: 'conflict'; reason: string }

/**
 * A row that is written once and never changed: a revision, an audit event.
 *
 * There is no third answer. Either the row is not there, or it is character for
 * character what this import would put there, or somebody else's row is sitting
 * on a key only this import should be able to name.
 */
export const rowStep = (what: string, expected: Expected, actual: Record<string, unknown> | undefined): RowStep => {
  const matched = matchRow(expected, actual)
  if (matched.match === 'absent') return { do: 'write' }
  if (matched.match === 'same') return { do: 'done' }
  return { do: 'conflict', reason: `${what} is already there and is not what this import would write: ${matched.differences.join('; ')}` }
}

export type BlobStep =
  | { do: 'reserve' }
  /** Reserved by this import, but the window has closed. Extend it against the value read. */
  | { do: 'extend'; reservedUntil: string }
  /** Reserved and still inside the window: put the bytes, then go live. */
  | { do: 'commit' }
  | { do: 'done' }
  | { do: 'conflict'; reason: string }

/**
 * Where an `ObjectBlob` row has got to, judged against both forms it may take.
 *
 * Two expectations rather than one, because the row legitimately has two shapes
 * on the way through and they differ in more than `state`: a reservation carries
 * `reservedUntil` and `blobStatePk` and no deadline, and a live row carries the
 * deadline (when the bytes expire at all) and neither of the other two. Asking
 * "is it one of these exactly" is what separates this import's half-finished
 * work from a row somebody else left — an `artifactId` that is not the one the
 * archive names, a row carrying both an `artifactId` and a `revisionId`, an
 * ephemeral key whose deadline is not the one being restored.
 *
 * `reaping` is called out by name. It is not a conflict anybody can fix by
 * looking: the collector claimed a lapsed reservation and is deleting the key,
 * and the answer is to invoke again once it has, when the row will be gone and
 * the reservation can be made afresh.
 */
export const blobStep = (args: {
  reserved: Expected
  live: Expected
  actual: Record<string, unknown> | undefined
  now: string
}): BlobStep => {
  const { actual } = args
  if (actual === undefined) return { do: 'reserve' }

  const asLive = matchRow(args.live, actual)
  if (asLive.match === 'same') return { do: 'done' }

  const asReserved = matchRow(args.reserved, actual)
  if (asReserved.match === 'same') {
    const until = String(actual.reservedUntil ?? '')
    return until > args.now ? { do: 'commit' } : { do: 'extend', reservedUntil: until }
  }

  if (actual.state === 'reaping') {
    return {
      do: 'conflict',
      reason:
        `the bytes at ${String(actual.s3Key)} are being collected (state reaping): a reservation this import made` +
        ' lapsed and the sweep claimed it. Invoke again once the collection has finished and the row is gone',
    }
  }
  // Reported against the live form, which is the row this import is on its way
  // to writing and therefore the one a reader wants the difference from.
  const differences = asLive.match === 'different' ? asLive.differences : []
  return {
    do: 'conflict',
    reason:
      `the ObjectBlob for ${String(actual.s3Key)} is neither the reservation nor the live row this import would` +
      ` write: ${differences.join('; ')}`,
  }
}

/**
 * Whether one object's commit transaction has already landed.
 *
 * Not the whole row, on purpose. The commit is the last step for an object, so
 * after it the owner or an agent may legitimately have edited the thing — a new
 * title, a new current revision, more tags — and requiring the row to still be
 * what was written would call that a conflict. What cannot change is the pair
 * that says the row is this import's: the id, which came out of the archive, and
 * `createdAt`, which no write after a creation touches.
 *
 * The revisions are not re-checked here because they were checked a step ago:
 * every revision on the chain, the current one included, was matched field for
 * field before this is reached.
 */
export const commitStep = (
  expected: { objectId: string; createdAt: string },
  actual: Record<string, unknown> | undefined,
): RowStep => {
  if (actual === undefined) return { do: 'write' }
  const createdAt = actual.createdAt === undefined ? undefined : String(actual.createdAt)
  if (createdAt === expected.createdAt) return { do: 'done' }
  return {
    do: 'conflict',
    reason:
      `object ${expected.objectId} is already in this deployment and was not created by this import:` +
      ` createdAt is ${show(createdAt)}, the archive says ${show(expected.createdAt)}`,
  }
}
/**
 * The order objects are written in: parents before their children.
 *
 * Deterministic, so that two invocations of the same import walk the same list
 * and a saved position means the same thing to both. Depth first, then id, and
 * an object whose parent is not in the archive sits at the top — the verifier
 * has already refused an archive where that is anything but `root`.
 */
export const orderObjects = (parents: Readonly<Record<string, string>>): string[] => {
  const ids = Object.keys(parents).sort()
  const depths = new Map<string, number>()
  const depthOf = (objectId: string, seen: Set<string>): number => {
    const known = depths.get(objectId)
    if (known !== undefined) return known
    const parent = parents[objectId]
    let depth = 0
    if (parent && parent !== ROOT_OBJECT_ID && parents[parent] !== undefined && !seen.has(objectId)) {
      seen.add(objectId)
      depth = depthOf(parent, seen) + 1
    }
    depths.set(objectId, depth)
    return depth
  }
  for (const objectId of ids) depthOf(objectId, new Set())
  return ids.sort((a, b) => {
    const byDepth = depths.get(a)! - depths.get(b)!
    return byDepth !== 0 ? byDepth : a < b ? -1 : a > b ? 1 : 0
  })
}

