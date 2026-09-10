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
import {
  contentKeepsCriteria,
  criteriaIn,
  isCalendarDay,
  readLegacyDueAt,
} from '../../amplify/shared/decisions'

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
 * The `YYYY-MM-DD` a date input shows for a stored due date, or nothing.
 *
 * A due date is a day and is stored as one, so what a date input wants is what
 * is already there. The instants are the ones written before that was true, and
 * the same question is asked of them here as by the migration — `readLegacyDueAt`,
 * so there is one rule and not a second opinion.
 *
 * Exact midnight UTC is shown as its day: that is what `new Date("2026-09-02")`
 * wrote, and its day is not in question. Reading it in UTC is the point — west
 * of UTC the local calendar day is the day *before* the one that was picked, and
 * an input filled from the local day would move the date one day earlier every
 * time somebody saved a task without touching the field. That is the display
 * bug, made permanent by a write.
 *
 * **Everything else is blank, which is the whole of it.** An instant carrying an
 * offset or a time that is not midnight names two days depending on how it is
 * read — `2026-09-02T23:00:00-08:00` normalises to the 3rd and reads as a
 * wall-clock day as the 2nd — and the migration will not choose between them,
 * because nothing recorded which was meant. It counts the row and a person
 * decides. Showing a day for one of those would let the screen decide instead:
 * `dueAtFromInput` would send it back on the next save made for the title or the
 * state, settling somebody's deadline without anybody touching the date field
 * and taking the row out of the count that is holding the migration's flag down.
 * Blank means "unchanged" on the way out, so the value stays there to be decided.
 * The listing still shows what is stored.
 */
export const dueAtInputValue = (iso?: string | null): string => {
  if (!iso) return ''
  const reading = readLegacyDueAt(iso)
  if (reading.form === 'day' || reading.form === 'midnight') return reading.day
  return ''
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
