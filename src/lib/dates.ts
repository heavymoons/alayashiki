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
 * Formatted in UTC because that is the zone it was written in: the date picker
 * hands over `YYYY-MM-DD`, which `new Date(...)` reads as midnight UTC. Read
 * back in a zone west of UTC, that midnight is still the previous evening, so
 * formatting it locally shows the day before the one the reader picked.
 *
 * This corrects the display. It does not correct the storage — an all-day date
 * kept as an instant is still an instant to every other client, which is
 * issue #16.
 */
export const formatDay = (iso: string, locale: Locale): string =>
  new Date(iso).toLocaleDateString(locale, { timeZone: 'UTC' })
