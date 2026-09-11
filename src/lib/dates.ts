import type { Locale } from '@/../amplify/shared/decisions'

/**
 * Dates in the reader's chosen language.
 *
 * Two functions rather than one, because the two kinds of value stored here
 * are not the same kind of thing and formatting them alike moves one of them.
 */

/**
 * A moment in time — created, updated, occurred, last used.
 *
 * **Client only.** No `timeZone` is given, so this reads the one the runtime is
 * set to, which is the reader's own in a browser and UTC in a Lambda. Every
 * caller renders after `useEffect` has fetched, so the browser is always the
 * one formatting; if that ever stops being true, this needs an explicit zone
 * rather than a different default.
 */
export const formatMoment = (iso: string, locale: Locale): string =>
  new Date(iso).toLocaleString(locale)

/**
 * A calendar day — a task's due date, and nothing else so far.
 *
 * Formatted in UTC, which is what makes one function enough for both forms. A
 * due date is stored as `YYYY-MM-DD` now, and `new Date(...)` reads that as
 * midnight UTC; the instant the task screen wrote before that was true is
 * midnight UTC already. Read back in a zone west of UTC, that midnight is the
 * previous evening, so formatting either of them locally shows the day before
 * the one the reader picked — which is the bug the storage change was made for,
 * and this is the half of it that has to keep working while both forms are in
 * the table.
 *
 * The table also holds instants at other times of day and instants carrying an
 * offset, which the migration counts rather than converts because they name two
 * days. This shows one of them, and only shows it: the day this picks is the
 * normalised one, which is a reading and not a decision. Deciding is a write,
 * and `dueAtInputValue` is where the screen declines to make it.
 */
export const formatDay = (iso: string, locale: Locale): string =>
  new Date(iso).toLocaleDateString(locale, { timeZone: 'UTC' })
