/**
 * What an import is allowed to conclude from a row that is already there.
 *
 * An import has no journal. Every key it writes is derived from an id the
 * archive carries — `pageId`, `revisionId`, `commentId`, a name — and the deployment
 * it writes into was empty and is held, so nobody else mints those keys. That
 * is what makes the deployment's own state readable as a record of how far this
 * import got: a row that is exactly what this import would have written is a row
 * this import wrote.
 *
 * "Exactly" is the whole of it, and it is why the judgement lives here rather
 * than at each of the places that needs it. A comparison that let one field
 * slide — a `pageId` on a name row, the `linkedAt` of a keyword row, the actor a
 * revision was rewritten to — would turn somebody else's row into
 * "already done" and carry on past it. So the rule is: match every field this
 * import manages, or stop.
 *
 * Nothing here talks to anything. The Lambda reads the row, builds what it
 * would have written, and asks this what that pair means.
 */

/** What an expected row says about each field: a value, or absent. */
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
  // `commentCount` of 1 and of '1' are not the same claim, so no coercion here.
  return false
}

const show = (value: unknown): string => (value === undefined ? 'absent' : JSON.stringify(value))

/**
 * Whether a row is the one an import would have written, field by field.
 *
 * A field the expectation leaves `undefined` has to be **absent** from the row,
 * not merely different: `deletedAt` on a page that is not deleted and
 * `activeCommentPk` on a hidden comment are exactly the fields a wrong row
 * carries and a right one does not.
 */
export const matchRow = (expected: Expected, actual: Record<string, unknown> | undefined): RowMatch => {
  if (actual === undefined) return { match: 'absent' }
  const differences: string[] = []
  for (const key of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const want = expected[key]
    const has = actual[key]
    if (!same(want, has)) differences.push(`${key}: expected ${show(want)}, is ${show(has)}`)
  }
  return differences.length === 0 ? { match: 'same' } : { match: 'different', differences }
}

// ---------------------------------------------------------------------------
// The steps, as the plan's table has them
// ---------------------------------------------------------------------------

export type RowStep = { do: 'write' } | { do: 'done' } | { do: 'conflict'; reason: string }

/**
 * A row that is written once and never changed by an import: a revision, a
 * comment, a page, a name, an audit event.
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
