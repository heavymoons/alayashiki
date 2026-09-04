/**
 * `BatchGetItem`, done the way every caller of it has to.
 *
 * Two rules are easy to get wrong once per call site and impossible to notice
 * afterwards. `BatchGetItem` refuses more than a hundred keys, so a caller that
 * hands it a page of anything larger fails on the day the page is full rather
 * than the day it was written. And it may answer with fewer rows than it was
 * asked for, naming the rest in `UnprocessedKeys`: treating those as absent
 * silently drops matching results, which is worse than being slow.
 *
 * The loop lives here, apart from the client, so it can be driven by a test
 * that counts the chunks and refuses a key the first time. Each call site keeps
 * only the part that is really its own — which table, and which key shape.
 */

/** One item's primary key, as `BatchGetItem` takes it. */
export type BatchKey = Record<string, unknown>

/** What `BatchGetItem` will accept in one request. Not a preference. */
export const BATCH_GET_MAX_KEYS = 100

/**
 * How many times an unprocessed key is asked for again before it is given up
 * on. Throttling is what produces them, and it clears in far less than four
 * round trips; a caller that still has keys left after this has a table in
 * trouble, and saying so is more useful than retrying forever inside a Lambda.
 */
const MAX_ATTEMPTS = 4

export type BatchGetPage = {
  found: Record<string, unknown>[]
  unprocessed: BatchKey[]
}

/**
 * Fetches every key, in chunks, retrying what DynamoDB could not do.
 *
 * The rows come back in whatever order they arrive: `BatchGetItem` promises
 * none, and neither does this. A caller that needs an order re-imposes it from
 * the ids it asked with.
 */
export const batchGetAll = async (
  keys: readonly BatchKey[],
  fetchChunk: (chunk: BatchKey[]) => Promise<BatchGetPage>,
): Promise<{ found: Record<string, unknown>[]; missing: number }> => {
  const found: Record<string, unknown>[] = []
  let missing = 0

  for (let i = 0; i < keys.length; i += BATCH_GET_MAX_KEYS) {
    let pending = keys.slice(i, i + BATCH_GET_MAX_KEYS) as BatchKey[]
    for (let attempt = 0; attempt < MAX_ATTEMPTS && pending.length > 0; attempt += 1) {
      const page = await fetchChunk(pending)
      found.push(...page.found)
      pending = page.unprocessed
    }
    missing += pending.length
  }

  return { found, missing }
}
