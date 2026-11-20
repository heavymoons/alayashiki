/**
 * Redacting past revisions and comments from the history screen (#231).
 *
 * What may be named, and what the call is sent. The server decides again —
 * it refuses the current revision, an event, a non-administrator and more
 * than `MAX_REDACTION_TARGETS` — so this only keeps the screen from offering
 * what would be refused.
 */
import { MAX_REDACTION_TARGETS } from '@/../amplify/shared/constants'

export { MAX_REDACTION_TARGETS }

/** The fields of a history row this reads. */
export type RedactableEntry = {
  entry: string
  revisionId?: string | null
  commentSk?: string | null
  redactedAt?: string | null
}

/**
 * The current revision: the first one in a history read newest first.
 *
 * Revisions are serialised by the compare-and-swap on `currentRevisionId`, so
 * the newest is the current one, and a row listed before it is newer still.
 * Null until a revision has been listed — and until then none is offered.
 */
export const newestRevisionId = (entries: readonly RedactableEntry[]): string | null =>
  entries.find((entry) => entry.entry === 'revision' && entry.revisionId)?.revisionId ?? null

/** How a row is held in the selection: `revision:` or `comment:` and its id. Null for a row that is neither. */
export const redactionKey = (entry: RedactableEntry): string | null => {
  if (entry.entry === 'revision' && entry.revisionId) return `revision:${entry.revisionId}`
  if (entry.entry === 'comment' && entry.commentSk) return `comment:${entry.commentSk}`
  return null
}

/**
 * Whether a row may be selected: a past revision or a comment, not redacted
 * already. Never the current revision — edit the page to replace that — and
 * never a status change, which records no text.
 */
export const canRedact = (entry: RedactableEntry, currentRevisionId: string | null): boolean => {
  if (entry.redactedAt) return false
  if (entry.entry === 'comment') return Boolean(entry.commentSk)
  if (entry.entry !== 'revision' || !entry.revisionId) return false
  return currentRevisionId !== null && entry.revisionId !== currentRevisionId
}

/** What `redactPageHistory` is sent for the selection. */
export const redactionArgs = (
  pageId: string,
  selected: Iterable<string>,
): { pageId: string; revisionIds: string[]; commentSks: string[] } => {
  const revisionIds: string[] = []
  const commentSks: string[] = []
  for (const key of selected) {
    // Split on the first colon only: a comment's sort key has colons of its own.
    const at = key.indexOf(':')
    const kind = key.slice(0, at)
    const id = key.slice(at + 1)
    if (kind === 'revision') revisionIds.push(id)
    else if (kind === 'comment') commentSks.push(id)
  }
  return { pageId, revisionIds, commentSks }
}

/**
 * Whether two versions can be compared line by line. A redacted version has
 * no body — the server answers it empty — and a diff against it would show
 * everything as added or removed, which is not what changed.
 */
export const comparable = (
  before: { redactedAt?: string | null },
  after: { redactedAt?: string | null },
): boolean => !before.redactedAt && !after.redactedAt
