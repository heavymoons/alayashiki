/**
 * What a `KeywordStat` row's index keys are, and what the rows are when they
 * are counted from scratch.
 *
 * Pure, and shared, for the reason `export-format.ts` is: the live writers
 * (`settleKeywordStat` in `functions/shared/pages.ts`) and the import both
 * decide which index a keyword belongs in, and two copies of that rule are two
 * chances for a restored workspace to list its vocabulary differently from the
 * one it came from.
 */
import { ISSUE_KEYWORD, keywordStatSk, normalizeName, vocabularyPk, wantedPk } from './keys'
import { formatOf, keywordsOf } from './page-format'

/**
 * The names a revision's text declares that may have a `KeywordStat` row:
 * every link its body makes, and — for a document — its title, normalised as
 * the row's key is. `#12` is left out: an issue reference is in the posting
 * list but never in the vocabulary (`bumpKeywordStats`), so it has no row.
 *
 * What a page's purge records on the page row before it empties a revision
 * (#231). A redaction records nothing: it keeps no trace of what it removed.
 */
export const purgeKeywordsOf = (revision: {
  content?: unknown
  title?: unknown
  type?: unknown
  /** The revision's body format (#339): a drawing's links are in its `<title>` and `<desc>`. */
  format?: unknown
}): string[] => {
  const found = new Set<string>()
  const content = typeof revision.content === 'string' ? revision.content : ''
  for (const keyword of keywordsOf(content, formatOf(revision.format))) {
    if (!ISSUE_KEYWORD.test(keyword)) found.add(keyword)
  }
  if (revision.type === 'document' && typeof revision.title === 'string') {
    const title = normalizeName(revision.title)
    if (title !== '' && !ISSUE_KEYWORD.test(title)) found.add(title)
  }
  return [...found]
}

/** The fields of a `KeywordStat` row the index keys are decided from. */
export type KeywordStatFacts = {
  keyword: string
  count: number
  lastLinkedAt?: string
  hasDocument: boolean
}

/**
 * Which of the two sparse indexes a row belongs in, as the keys it carries.
 *
 * `byRecentUse` holds a keyword while anything links it — a count above zero
 * and a time to order it by. `byWanted` holds the subset of those that no
 * document has as its title (#118 §8-4). A key the rule does not call for is
 * listed in `remove`, so a writer moving a row out of an index takes the key
 * off rather than leaving a stale one behind.
 */
export const keywordStatIndexKeys = (
  workspaceId: string,
  row: KeywordStatFacts,
): { set: Record<string, string>; remove: string[] } => {
  const listed = row.count > 0 && row.lastLinkedAt !== undefined
  const wanted = listed && !row.hasDocument
  const set: Record<string, string> = {}
  const remove: string[] = []
  if (listed) {
    set.vocabularyPk = vocabularyPk(workspaceId)
    set.vocabularySk = keywordStatSk(row.lastLinkedAt!, row.keyword)
  } else {
    remove.push('vocabularyPk', 'vocabularySk')
  }
  if (wanted) {
    set.wantedPk = wantedPk(workspaceId)
    set.wantedSk = keywordStatSk(row.lastLinkedAt!, row.keyword)
  } else {
    remove.push('wantedPk', 'wantedSk')
  }
  return { set, remove }
}

/** One page's posting rows, as an import is about to write them. */
export type PostingFacts = { keyword: string; linkedAt: string }[]

/**
 * The `KeywordStat` rows a set of posting lists and document titles call for,
 * sorted by keyword.
 *
 * - `count` is the number of posting rows for the keyword. `#12` is not
 *   counted, nor given a row at all: it is in the posting list so an issue's
 *   references can be found, and it is not vocabulary (#118 §8-5).
 * - `hasDocument` is whether a live document has the keyword as its title,
 *   which is what its `t:` name row says.
 * - `lastLinkedAt` is the latest `linkedAt` among those rows. The live tally
 *   records instead the moment a count last went up, which survives the link
 *   that raised it being removed again; a rebuild has only the links that are
 *   still there, so a keyword whose most recent linker since unlinked it is
 *   ordered by the link before that. That is the one way a rebuilt row can
 *   differ from the live one it replaces.
 * - Every document title gets a row, at a count of zero if nothing links it.
 *   Without one, the first page to link that title later would create the row
 *   with no `hasDocument`, and the keyword would be listed as wanted although
 *   its document exists.
 */
export const rebuildKeywordStats = (
  postings: readonly PostingFacts[],
  documentTitles: readonly string[],
): KeywordStatFacts[] => {
  const rows = new Map<string, KeywordStatFacts>()
  const titles = new Set(documentTitles)
  const rowOf = (keyword: string): KeywordStatFacts => {
    let row = rows.get(keyword)
    if (!row) {
      row = { keyword, count: 0, hasDocument: titles.has(keyword) }
      rows.set(keyword, row)
    }
    return row
  }
  for (const posting of postings) {
    for (const { keyword, linkedAt } of posting) {
      if (ISSUE_KEYWORD.test(keyword)) continue
      const row = rowOf(keyword)
      row.count += 1
      if (row.lastLinkedAt === undefined || linkedAt > row.lastLinkedAt) row.lastLinkedAt = linkedAt
    }
  }
  for (const title of titles) rowOf(title)
  return [...rows.values()].sort((a, b) => (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0))
}
