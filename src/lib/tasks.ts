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
import { contentKeepsCriteria, criteriaIn, isCalendarDay } from '../../amplify/shared/decisions'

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
 * A due date is a day and is stored as one, so what a date input wants is what
 * is already there. The instants are the ones written before that was true, and
 * they are read in UTC for the reason `formatDay` gives: `new Date("2026-09-02")`
 * is midnight UTC, so anywhere west of UTC the local calendar day is the day
 * before the one that was picked. An input filled from the local day would move
 * the date one day earlier every time somebody saved a task without touching
 * the field — the display bug, made permanent by a write.
 */
export const dueAtInputValue = (iso?: string | null): string => {
  if (!iso) return ''
  // Nothing can observe this line, and it stays. `new Date('2026-09-02')` is
  // midnight UTC and the two lines below give back the same ten characters, so
  // removing it changes no answer — which is why no test dies for it. What it
  // says is that a day needs no interpreting, and it is what keeps that true if
  // the reading below ever stops being in UTC.
  if (isCalendarDay(iso)) return iso
  const at = new Date(iso)
  // A value nothing can read is not a date to put in a date input; the row
  // still shows whatever was stored.
  if (Number.isNaN(at.getTime())) return ''
  return at.toISOString().slice(0, 10)
}

/**
 * What a date input's value is stored as, or nothing at all.
 *
 * The day itself, unchanged. It used to become `at.toISOString()`, which is how
 * a date the reader picked was stored as midnight UTC and read back in
 * California as the day before — the bug this whole change is about. The field
 * already holds `YYYY-MM-DD`; anything else it could hold is not a day, and the
 * server refuses it, so the screen does not send it.
 *
 * Empty means "unchanged", not "cleared". `mergedTaskFacet` reads an omitted
 * `dueAt` as unchanged and has no way to spell "there is no date now", and an
 * empty string is not omitted: the server now refuses it rather than storing a
 * date that sorts before every real one. So the screen says nothing instead of
 * pretending, and removing a due date waits for a value that means gone.
 */
export const dueAtFromInput = (value: string): string | undefined => {
  const day = value.trim()
  if (!isCalendarDay(day)) return undefined
  return day
}
