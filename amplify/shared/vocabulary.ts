/**
 * The tag vocabulary, as code rather than as advice.
 *
 * Agents are told in a tool description what raw material to send — a git
 * remote, the URLs they are working from, what kind of act this was — and the
 * normalisation happens here. A vocabulary that lives only in prose is a
 * vocabulary that drifts: two agents write `project:Alayashiki本体` and
 * `project:alayashiki` and neither finds the other.
 *
 * The same functions run on the write path, so an agent that never calls
 * `suggest_tags` still lands on the standard form.
 */
import { MAX_ANCHOR_SOURCE_CHARS, MAX_SUGGEST_CANDIDATES } from './constants'
import { normalizeName } from './keys'

/**
 * What kind of act an object records. A recommendation, not a constraint:
 * anything outside it is kept as a plain tag rather than rejected, because a
 * vocabulary that refuses unfamiliar work is one people route around.
 */
export const TYPES = [
  'decision',
  'research',
  'meeting',
  'runbook',
  'incident',
  'plan',
  'draft',
  'review',
  'summary',
  'progress',
  'note',
] as const

/** Whether what an object says is still meant to be believed. */
export const STATUSES = ['current', 'draft', 'superseded'] as const

const TYPE_SYNONYMS: Record<string, (typeof TYPES)[number]> = {
  adr: 'decision',
  decided: 'decision',
  決定: 'decision',
  investigation: 'research',
  調査: 'research',
  minutes: 'meeting',
  議事録: 'meeting',
  postmortem: 'incident',
  障害: 'incident',
  outage: 'incident',
  roadmap: 'plan',
  計画: 'plan',
  wip: 'draft',
  下書き: 'draft',
  feedback: 'review',
  レビュー: 'review',
  digest: 'summary',
  要約: 'summary',
  progress: 'progress',
  進捗: 'progress',
  runbook: 'runbook',
  手順書: 'runbook',
}

const STATUS_SYNONYMS: Record<string, (typeof STATUSES)[number]> = {
  active: 'current',
  live: 'current',
  現行: 'current',
  wip: 'draft',
  下書き: 'draft',
  obsolete: 'superseded',
  outdated: 'superseded',
  廃止: 'superseded',
  旧: 'superseded',
}

/** A tag value: NFKC, case-folded, spaces collapsed to hyphens. */
export const normalizeTagValue = (raw: string): string => normalizeName(raw).replace(/\s+/g, '-')
const value = normalizeTagValue

/**
 * `git@github.com:owner/name.git` and `https://github.com/owner/name` are the
 * same repository, and an agent has whichever one the remote happens to hold.
 */
const SLASH = '/'.charCodeAt(0)

/**
 * A path without the slashes at its edges, walked once from each end.
 *
 * `/\/+$/` reads as one pass and is not one: against a run of slashes followed
 * by anything else, the engine starts the trailing match at each position in
 * turn and fails at the end of each, so the cost grows with the square of the
 * run. A hundred thousand slashes took four seconds of a thirty-second Lambda,
 * and the ten reserved for MCP could be held by ten strings. Counting in from
 * the ends cannot do that.
 */
const withoutEdgeSlashes = (value: string, both: boolean): string => {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === SLASH) end -= 1
  let start = 0
  if (both) while (start < end && value.charCodeAt(start) === SLASH) start += 1
  return value.slice(start, end)
}

export const repoTag = (remote: string): string | null => {
  if (remote.length > MAX_ANCHOR_SOURCE_CHARS) return null
  const trimmed = remote.trim().replace(/\.git$/, '')
  const ssh = /^[\w.-]+@([\w.-]+):(.+)$/.exec(trimmed)
  if (ssh?.[1] && ssh[2]) return `repo:${ssh[1].toLowerCase()}/${ssh[2].toLowerCase()}`
  try {
    const url = new URL(trimmed)
    const path = withoutEdgeSlashes(url.pathname, true)
    return path ? `repo:${url.hostname.toLowerCase()}/${path.toLowerCase()}` : null
  } catch {
    return null
  }
}

/**
 * The canonical form of an external thing the work is about.
 *
 * Query strings and fragments are dropped: the same document reached through a
 * search result and through a bookmark has to land on one tag, or the anchor
 * stops anchoring.
 */
export const urlTag = (raw: string): string | null => {
  if (raw.length > MAX_ANCHOR_SOURCE_CHARS) return null
  try {
    const url = new URL(raw.trim())
    if (!/^https?:$/.test(url.protocol)) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    const path = withoutEdgeSlashes(url.pathname, false)
    return `url:${host}${path}`.toLowerCase()
  } catch {
    return null
  }
}

/**
 * The ISO week a moment falls in, as `2026-W35`.
 *
 * Usage is bucketed by week rather than kept as one running total, so a name
 * that was busy last year and is dead now can be told apart from one being
 * adopted this month. A single counter cannot express that difference, and it
 * is exactly the difference between a tag worth suggesting and one worth
 * leaving alone.
 */
export const isoWeek = (at: Date): string => {
  const date = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
  // ISO weeks belong to the year containing their Thursday.
  const day = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - day)
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1)
  const week = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7)
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/** The attribute a week's count lives in. Flat rather than nested: `ADD` creates it, a map would need initialising first. */
export const weekAttribute = (week: string): string => `w${week.replace('-', '')}`

/** How many weeks of buckets a tag keeps. */
export const WEEKS_KEPT = 8

/** The window "recent" means when ranking suggestions. */
export const RECENT_WEEKS = 4

/** The part before the colon, or `plain` for a tag that has none. */
export const namespaceOf = (tag: string): string => {
  const index = tag.indexOf(':')
  return index > 0 ? tag.slice(0, index) : 'plain'
}

export type Candidates = {
  /** `git remote get-url origin`, verbatim. */
  gitRemote?: string | null
  /** Whatever the work is being read from or written to. */
  urls?: readonly string[] | null
  /** What a person calls this body of work. */
  project?: string | null
  /** What kind of act this was, in the agent's own words. */
  type?: string | null
  /** Whether it is still meant to be believed. */
  status?: string | null
  /** Anything else worth finding this by. */
  extra?: readonly string[] | null
}

export type Suggestion = {
  tags: string[]
  /** What could not be turned into a tag, and why — so the caller can send better material. */
  dropped: { candidate: string; reason: string }[]
}

/**
 * Turns what an agent has into the tags this workspace uses.
 *
 * A GitHub URL yields both the page and the repository it belongs to: an agent
 * looking for "work on this repository" and one looking for "work on this
 * issue" are asking different questions, and collapsing them loses the first.
 */
export const suggestTags = (candidates: Candidates): Suggestion => {
  const tags: string[] = []
  const dropped: { candidate: string; reason: string }[] = []

  /**
   * Counted before anything is normalised, because the count is the cost.
   *
   * Everything below this is work per candidate, and the caller's own
   * namespace lookups are one query per candidate after that — so a number
   * nobody checked here is a number that arrives at a shared resolver. It
   * refuses rather than taking the first forty: an answer about a subset the
   * caller did not choose reads as an answer about what was asked.
   */
  const asked =
    (candidates.gitRemote ? 1 : 0) +
    (candidates.urls?.length ?? 0) +
    (candidates.project ? 1 : 0) +
    (candidates.type ? 1 : 0) +
    (candidates.status ? 1 : 0) +
    (candidates.extra?.length ?? 0)
  if (asked > MAX_SUGGEST_CANDIDATES) {
    throw new Error(`at most ${MAX_SUGGEST_CANDIDATES} things to suggest tags for: ${asked} were given`)
  }

  /**
   * Too long to be anything a tag is derived from, said with that reason.
   *
   * `dropped` rather than a refusal: one unusable candidate beside nine good
   * ones is what this channel is for, and the tool promises that anything it
   * could not use comes back with the reason. The reason has to be this one —
   * the URL path would otherwise report "not an http(s) URL", which is a
   * different fault and sends the caller to fix the wrong thing.
   */
  const tooLong = (candidate: string): boolean => {
    if (candidate.length <= MAX_ANCHOR_SOURCE_CHARS) return false
    dropped.push({
      candidate: candidate.slice(0, 120),
      reason: `longer than ${MAX_ANCHOR_SOURCE_CHARS} characters`,
    })
    return true
  }

  if (candidates.gitRemote && !tooLong(candidates.gitRemote)) {
    const tag = repoTag(candidates.gitRemote)
    if (tag) tags.push(tag)
    else dropped.push({ candidate: candidates.gitRemote, reason: 'not a git remote this understands' })
  }

  for (const raw of candidates.urls ?? []) {
    if (tooLong(raw)) continue
    const tag = urlTag(raw)
    if (!tag) {
      dropped.push({ candidate: raw, reason: 'not an http(s) URL' })
      continue
    }
    tags.push(tag)
    const repo = /^url:github\.com\/([^/]+)\/([^/]+)/.exec(tag)
    if (repo) tags.push(`repo:github.com/${repo[1]}/${repo[2]}`)
  }

  if (candidates.project && !tooLong(candidates.project)) {
    tags.push(`project:${value(candidates.project)}`)
  }

  if (candidates.type && !tooLong(candidates.type)) {
    const raw = value(candidates.type)
    const mapped = TYPE_SYNONYMS[raw] ?? (TYPES as readonly string[]).find((t) => t === raw)
    if (mapped) tags.push(`type:${mapped}`)
    else dropped.push({ candidate: candidates.type, reason: `not one of: ${TYPES.join(', ')}` })
  }

  if (candidates.status && !tooLong(candidates.status)) {
    const raw = value(candidates.status)
    const mapped = STATUS_SYNONYMS[raw] ?? (STATUSES as readonly string[]).find((s) => s === raw)
    if (mapped) tags.push(`status:${mapped}`)
    else dropped.push({ candidate: candidates.status, reason: `not one of: ${STATUSES.join(', ')}` })
  }

  for (const raw of candidates.extra ?? []) {
    if (tooLong(raw)) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const [namespace, ...rest] = trimmed.split(':')
    tags.push(rest.length > 0 ? `${value(namespace ?? '')}:${value(rest.join(':'))}` : value(trimmed))
  }

  return { tags: Array.from(new Set(tags.filter(Boolean))), dropped }
}

/**
 * The same normalisation applied to tags arriving on a write.
 *
 * Machine-maintained namespaces are left alone: they are written by the
 * transaction, not by a caller, and re-normalising them would corrupt ids.
 */
const MACHINE = /^(userId|user|objectId|agent|finishedBy):/

export const normalizeTags = (tags: readonly string[]): string[] =>
  Array.from(
    new Set(
      tags
        .map((tag) => tag.trim())
        .filter(Boolean)
        .map((tag) => {
          if (MACHINE.test(tag)) return tag
          const [namespace, ...rest] = tag.split(':')
          return rest.length > 0
            ? `${value(namespace ?? '')}:${value(rest.join(':'))}`
            : value(tag)
        }),
    ),
  )

/**
 * Namespaces a capture may not route with, because they decide instead.
 *
 * `capture` writes lines into `inbox` and settles nothing about them — who
 * does it, whether an agent may take it, what finished means. `context:` and
 * `user:` answer the first two, so a capture carrying them would skip the
 * triage that `claim_task` exists to require. The rest are written by the
 * transaction rather than by a caller.
 */
const DECIDING = /^(context|user|userId|objectId|agent|finishedBy):/

/**
 * The tags a capture files its lines under.
 *
 * The same vocabulary `find_context` and `record_finding` take, normalised the
 * same way, and — this is the whole point — left alone when it already names a
 * namespace. Prefixing `repo:github.com/owner/name` with `project:` produces a
 * tag matching nothing anybody will search for: the task is written, and then
 * it cannot be found from the work it came out of.
 */
export const captureRoutingTags = (anchors: readonly string[]): string[] => {
  const tags = normalizeTags(anchors)
  const deciding = tags.filter((tag) => DECIDING.test(tag))
  if (deciding.length > 0) {
    throw new Error(
      `capture decides nothing about a task, so it cannot carry ${deciding.join(', ')}; ` +
        'that is decided when the task leaves inbox',
    )
  }
  return tags
}

/**
 * How close two tags are, as a Dice coefficient over character bigrams.
 *
 * The problem this solves is not spelling but naming: `project:alayashiki-本体`
 * and `project:alayashiki` are the same work under two names, and no amount of
 * normalisation merges them, because the difference is a person's choice rather
 * than a form. Showing the second when someone is about to mint the first is
 * the only thing that helps.
 */
export const similarity = (a: string, b: string): number => {
  if (a === b) return 1
  const bigrams = (value: string): string[] =>
    Array.from({ length: Math.max(value.length - 1, 0) }, (_, i) => value.slice(i, i + 2))
  const first = bigrams(a)
  const second = bigrams(b)
  if (first.length === 0 || second.length === 0) return 0

  const pool = new Map<string, number>()
  for (const gram of first) pool.set(gram, (pool.get(gram) ?? 0) + 1)

  let shared = 0
  for (const gram of second) {
    const left = pool.get(gram) ?? 0
    if (left > 0) {
      shared += 1
      pool.set(gram, left - 1)
    }
  }
  return (2 * shared) / (first.length + second.length)
}

export type KnownTag = {
  tag: string
  /** Every use since the tag first appeared. */
  count: number
  /** Uses within the recent window — what says whether the name is alive now. */
  recentCount?: number | null
  lastUsedAt?: string | null
}

/**
 * Existing tags close enough to be what the caller meant.
 *
 * Closeness decides first. Then recent use, then use overall — a name that was
 * busy two years ago and untouched since is not the convention any more, and
 * ranking it above one in active use would push people back onto a dead name.
 */
export const similarTags = (
  candidate: string,
  known: readonly KnownTag[],
  { threshold = 0.55, limit = 3 } = {},
): (KnownTag & { similarity: number })[] =>
  known
    .filter((entry) => entry.tag !== candidate && namespaceOf(entry.tag) === namespaceOf(candidate))
    .map((entry) => ({ ...entry, similarity: similarity(candidate, entry.tag) }))
    .filter((entry) => entry.similarity >= threshold)
    .sort(
      (a, b) =>
        b.similarity - a.similarity ||
        (b.recentCount ?? 0) - (a.recentCount ?? 0) ||
        b.count - a.count,
    )
    .slice(0, limit)

/**
 * The namespace for what a record is *about*, as opposed to where it is filed.
 *
 * Every other namespace answers a filing question — which repository, which
 * project, what kind of act, whose it is. None of them says what the thing is
 * about, so two records as unlike as cursor pagination and a Cognito relying
 * party are indistinguishable once they carry the same `project:`. Recall works
 * on subject matter, which is why it could not work here.
 */
export const TOPIC_NAMESPACE = 'topic'

/**
 * How much of the workspace a tag fails to exclude.
 *
 * A tag on nearly everything is not a strong tag; it is not a tag at all. The
 * test worth applying is whether "not X" describes a real set — `not about
 * complexity` is most of a workspace, `not about technology` is empty — and the
 * share of objects carrying it is the measurable form of that.
 *
 * Frequency is the symptom rather than the fault. A specific concept can be
 * common and still be a good tag; it is generality that hurts, and generality
 * is what a tag on 80% of everything is evidence of.
 */
export const OVER_BROAD_SHARE = 0.4

export const isOverBroad = (count: number, total: number): boolean =>
  total >= 20 && count / total >= OVER_BROAD_SHARE

/**
 * Pairs that always travel together, where one of them is doing no work.
 *
 * If every object carrying `topic:cursor` also carries `topic:pagination`, the
 * second distinguishes nothing the first has not already distinguished. That is
 * a candidate for merging, not a rule — sometimes two concepts genuinely always
 * co-occur in one workspace and would stop doing so in another.
 */
export const REDUNDANT_SHARE = 0.95

export const isRedundant = (together: number, count: number): boolean =>
  count >= 5 && together / count >= REDUNDANT_SHARE

/**
 * The pairs of subjects a set of tags records as having occurred together.
 *
 * Sorted and joined so that one pair has one row however it is encountered, and
 * limited to topics: two records sharing a `project:` are filed together, not
 * related.
 */
export const topicPairs = (tags: readonly string[]): string[] => {
  const topics = [...new Set(tags.filter((tag) => tag.startsWith(`${TOPIC_NAMESPACE}:`)))].sort()
  const pairs: string[] = []
  for (let i = 0; i < topics.length; i += 1) {
    for (let j = i + 1; j < topics.length; j += 1) pairs.push(`${topics[i]}|${topics[j]}`)
  }
  return pairs
}

/** One row a delete has made wrong, and which table it is in. */
export type VocabularyTarget = { kind: 'tag' | 'pair'; key: string }

/**
 * Everything one object's tags oblige a cleanup job to correct, in a fixed
 * order.
 *
 * The order is the whole point: a job's progress is a position in this list, so
 * the same list has to come back from the same tags on the next invocation, in
 * another Lambda, days later. Both halves are already deterministic — the tags
 * in the order the job stored them, then `topicPairs`, which sorts — and this
 * says so in one place rather than leaving each caller to concatenate them the
 * same way and hope.
 *
 * Tags come first because they are what the object had; the pairs are derived
 * from them, and forty tags derive up to seven hundred and eighty pairs. That
 * ratio is why this is a job at all.
 */
export const vocabularyTargets = (tags: readonly string[]): VocabularyTarget[] => [
  ...tags.map((tag) => ({ kind: 'tag' as const, key: tag })),
  ...topicPairs(tags).map((pair) => ({ kind: 'pair' as const, key: pair })),
]
