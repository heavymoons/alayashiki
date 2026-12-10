/**
 * The keywords offered over the issue lists (#336): the ones most open issues
 * link, and the ones this browser filtered by lately. No React, so the rules
 * can be tested without one.
 */

/** How many of the most linked keywords are offered. */
export const MAIN_KEYWORDS = 6

/** How many keywords filtered by are remembered. */
export const RECENT_KEYWORDS = 10

const STORAGE_KEY = 'alayashiki:issueKeywords'

/** A keyword as the server keeps it: normalised the way a title is, so `Foo` and `foo` are one. */
export const normalizeKeyword = (value: string): string => value.normalize('NFKC').trim().toLowerCase()

export type KeywordCount = { keyword: string; count: number }

/** One batch of `countOpenIssueKeywords` added to the counts so far. */
export const addCounts = (total: Map<string, number>, batch: readonly KeywordCount[]): Map<string, number> => {
  for (const { keyword, count } of batch) total.set(keyword, (total.get(keyword) ?? 0) + count)
  return total
}

/** The most linked keywords, most first, a tie in keyword order. */
export const topKeywords = (total: ReadonlyMap<string, number>, limit = MAIN_KEYWORDS): KeywordCount[] =>
  [...total]
    .map(([keyword, count]) => ({ keyword, count }))
    .sort((a, b) => b.count - a.count || (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0))
    .slice(0, limit)

/** A keyword filtered by, first, and once: the same one again moves to the front. */
export const rememberKeyword = (recent: readonly string[], keyword: string): string[] => {
  const key = normalizeKeyword(keyword)
  if (key === '') return [...recent]
  return [key, ...recent.filter((other) => other !== key)].slice(0, RECENT_KEYWORDS)
}

export const forgetKeyword = (recent: readonly string[], keyword: string): string[] =>
  recent.filter((other) => other !== keyword)

/** The remembered keywords not already offered among the most linked. */
export const recentNotMain = (recent: readonly string[], main: readonly KeywordCount[]): string[] =>
  recent.filter((keyword) => !main.some((top) => top.keyword === keyword))

type KeywordStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const storage = (): KeywordStorage | undefined => {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage ?? undefined
  } catch (cause) {
    console.error('localStorage is not reachable; recent keywords are not kept', cause)
    return undefined
  }
}

/** The keywords this browser filtered by lately; anything unreadable is none. */
export const readRecentKeywords = (from: KeywordStorage | undefined = storage()): string[] => {
  try {
    const parsed: unknown = JSON.parse(from?.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, RECENT_KEYWORDS)
      : []
  } catch (cause) {
    console.error('recent keywords could not be read', cause)
    return []
  }
}

export const writeRecentKeywords = (recent: readonly string[], to: KeywordStorage | undefined = storage()) => {
  try {
    if (recent.length === 0) to?.removeItem(STORAGE_KEY)
    else to?.setItem(STORAGE_KEY, JSON.stringify(recent.slice(0, RECENT_KEYWORDS)))
  } catch (cause) {
    console.error('recent keywords could not be saved', cause)
  }
}
