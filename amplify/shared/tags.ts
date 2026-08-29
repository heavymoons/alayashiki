import { MAX_TAGS_PER_OBJECT } from './constants'
import { participantTag } from './keys'
import { normalizeTags } from './vocabulary'

/**
 * Adds the machine-maintained namespaces to what the writer asked for.
 *
 * `userId:` is participation as an index: it finds candidates, and the
 * revisions decide who actually did what. Editing one breaks retrieval, never
 * authorship.
 */
export const mergeMachineTags = (tags: readonly string[], memberId: string): string[] => {
  // Normalising here rather than only in `suggest_tags` is what makes the
  // vocabulary a mechanism: an agent that never asks for a suggestion still
  // writes tags in the form everyone else queries by.
  const merged = Array.from(new Set([...normalizeTags(tags), participantTag(memberId)]))
  if (merged.length > MAX_TAGS_PER_OBJECT) {
    // The cap is what bounds the transaction: 40 tags keep the action count
    // under `TransactWriteItems`' limit of 100 in the worst case.
    throw new Error(
      `an object may carry at most ${MAX_TAGS_PER_OBJECT} tags, machine-maintained ones included`,
    )
  }
  return merged
}

/** What the transaction has to write: new rows, dead rows, and the rows whose sort key moves. */
export const diffTags = (
  before: readonly string[],
  after: readonly string[],
): { added: string[]; removed: string[]; kept: string[] } => {
  const beforeSet = new Set(before)
  const afterSet = new Set(after)
  return {
    added: after.filter((tag) => !beforeSet.has(tag)),
    removed: before.filter((tag) => !afterSet.has(tag)),
    kept: after.filter((tag) => beforeSet.has(tag)),
  }
}
