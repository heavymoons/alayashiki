/**
 * The decisions the task screen makes, separated from the screen.
 *
 * None of these touch the network or the DOM, which is what lets them be
 * tested: how a stored due date becomes the value a date input shows, what an
 * emptied date field means, and whether an edit to a body is one the server
 * will take.
 */
// Relative, like the schema import in `client.ts`, because these are values
// rather than types: the `@/` alias is a compiler setting the test runner does
// not share, and a type-only import survives that because it is erased.
import { contentKeepsCriteria, criteriaIn } from '../../amplify/shared/decisions'

/**
 * Whether the screen may send this body, asked with the server's own rule.
 *
 * Re-exported rather than reimplemented. The check that matters is the one in
 * the resolver — every other client reaches the body without passing through
 * here — and this one exists so the reader is told before a round trip, not so
 * there is a second opinion about what a criteria block is.
 */
export { contentKeepsCriteria, criteriaIn }

/**
 * The `YYYY-MM-DD` a date input shows for a stored due date.
 *
 * Read in UTC, for the reason `formatDay` gives: a due date is written as
 * midnight UTC, so anywhere west of UTC the local calendar day is the day
 * before the one that was picked. An input filled from the local day would
 * move the date one day earlier every time somebody saved a task without
 * touching the field — the display bug, made permanent by a write.
 */
export const dueAtInputValue = (iso?: string | null): string => {
  if (!iso) return ''
  const at = new Date(iso)
  // A value nothing can read is not a date to put in a date input; the row
  // still shows whatever was stored.
  if (Number.isNaN(at.getTime())) return ''
  return at.toISOString().slice(0, 10)
}

/**
 * What a date input's value is stored as, or nothing at all.
 *
 * Empty means "unchanged", not "cleared". `mergedTaskFacet` reads an omitted
 * `dueAt` as unchanged and has no way to spell "there is no date now", and an
 * empty string is not omitted: it would be written as a due date that sorts
 * before every real one rather than removing anything. So the screen says so
 * instead of pretending, and removing a due date waits for #16 to give the
 * field a value that means gone.
 */
export const dueAtFromInput = (value: string): string | undefined => {
  const day = value.trim()
  if (day === '') return undefined
  const at = new Date(day)
  if (Number.isNaN(at.getTime())) return undefined
  return at.toISOString()
}
