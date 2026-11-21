/**
 * What of a failed call a log line may carry (#231).
 *
 * A refusal is something the server decided, and its words may quote what the
 * caller sent — `no document is titled "…"`, `a document titled "…" already
 * exists` — which puts a page's title in a log kept for a month
 * (`LOG_RETENTION`), where no purge reaches. So a refusal is logged by its
 * code and type alone; the caller is still told the whole message. Anything
 * else is something nobody decided, and is logged whole, because that is what
 * diagnosing it needs. Lines written before this are as they were.
 *
 * A module of its own rather than part of `appsync.ts`, which the tests of the
 * handler replace whole: the handler's own log line needs this too.
 */

/** The codes a page field's refusal starts with (`PageRefusal`), and the colon after. */
const REFUSAL = /^(invalid|conflict|nameTaken|notFound|gone|importing|forbidden):/

/** The refusal code a message starts with, or nothing for a message that is not a refusal. */
export const refusalCodeOf = (message: unknown): string | undefined =>
  typeof message === 'string' ? REFUSAL.exec(message)?.[1] : undefined

/** One of AppSync's `errors`, as `appsync.errors` logs it. */
export const loggableError = (error: { message?: unknown; errorType?: unknown }): Record<string, unknown> => {
  const code = refusalCodeOf(error.message)
  return code === undefined ? { ...error } : { code, errorType: error.errorType }
}
