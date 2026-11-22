/**
 * The decisions the handlers make before they touch the database.
 *
 * They live here rather than inline because they are the parts most worth
 * testing: each one is a rule a review found broken at least once, and none of
 * them needs AWS to be exercised.
 */

import { MAX_WORKSPACE_DESCRIPTION_BYTES, WORKSPACE_PURPOSES } from './constants'
import { clampBytes, utf8ByteLength } from './content'
import { breaksLine, normalizeName } from './keys'

/** A project name as it is compared: NFKC, case-folded, spaces collapsed to hyphens. */
const normalizeTagValue = (raw: string): string => normalizeName(raw).replace(/\s+/g, '-')

/**
 * Which agent a write is attributed to.
 *
 * A signed-in person is the web UI whatever the request says. Only a caller
 * that reached the API with an IAM identity — the MCP handler, which has
 * already verified an API key — may name an agent.
 */
export const attributedAgent = (
  identity: { sub?: string; userArn?: string } | null | undefined,
  declared: string | null | undefined,
): string | undefined => {
  if (identity?.sub) return 'web'
  if (identity?.userArn && declared) return declared
  return undefined
}

/**
 * Which actor a write is attributed to.
 *
 * Same rule, and the reason is the same: an argument from a browser is a claim
 * about somebody else's identity. An IAM caller is trusted to name the actor
 * without the role that signed being checked: IAM is the boundary. The app
 * grants the MCP function's role only the fields it sends (#140); account
 * administrators can also grant other principals access to the API, letting
 * them name the actor too.
 */
export const attributedActor = (
  identity: { sub?: string; userArn?: string } | null | undefined,
  declared: string | null | undefined,
): string | null => {
  if (identity?.sub) return identity.sub
  if (identity?.userArn && declared) return declared
  return null
}

/**
 * How a redaction's caller is checked inside its own transaction (#231).
 *
 * A signed-in person is their `Member` row, and any `credential` they send is
 * discarded — as `actorId` is — because a browser has no business naming an
 * API key. The MCP handler, the one IAM caller, must name the key it
 * authenticated with (its `tokenHash`), so the transaction can hold that the
 * key is still unrevoked, unexpired and the actor's: without it there is no
 * key to hold, and the call is refused rather than trusted. Nothing else here
 * takes a credential; every other operation keeps the trust it had (#140).
 */
export type RedactionCaller = { via: 'session' } | { via: 'key'; tokenHash: string }

export const redactionCaller = (
  identity: { sub?: string; userArn?: string } | null | undefined,
  credential: string | null | undefined,
): RedactionCaller | null => {
  if (identity?.sub) return { via: 'session' }
  if (identity?.userArn && typeof credential === 'string' && credential !== '') {
    return { via: 'key', tokenHash: credential }
  }
  return null
}

/**
 * A cursor, sealed with the deployment that issued it.
 *
 * Every deployment calls its workspace `ws-default` and its cursors are plain
 * index positions, so one handed to a different alayashiki is accepted as a
 * valid bound and silently skips whatever lies between. An agent connected to
 * two of them is one mixed-up variable away from losing history without an
 * error anywhere.
 */
/**
 * Marks a sealed cursor, and makes an *older* deployment fail safely.
 *
 * The prefix is not decoration. During a rollout the deployments cannot be
 * updated at once, so a sealed cursor will reach a server that has never heard
 * of the envelope and will use it raw as a `wsUpdatedSk > :since` bound. Bare
 * base64 begins with `ey`, which sorts after every real key (`2026-...`), so
 * that server would answer with nothing and skip history — exactly the silent
 * skip this was written to stop, back again for the length of the rollout.
 *
 * `!` sorts before every key a feed can hold, so an old server reads it as
 * "from the beginning" and re-sends. Repeats are safe; gaps are not. It is
 * outside the base64 alphabet, so it cannot occur by accident.
 *
 * It does not, however, break an old decoder: Node's base64 decoder skips
 * characters outside the alphabet, so an old *listing* still recovers the
 * envelope. What stops that one is the envelope's shape — `{ref, k}` is not a
 * table key, so DynamoDB refuses it as an `ExclusiveStartKey`. Loudly wrong
 * rather than quietly wrong, which is the property that matters; the mark is
 * what saves the change feed, and the shape is what saves the listings.
 */
const SEAL = '!'

export const sealCursor = (workspaceRef: string, k: unknown): string =>
  SEAL + Buffer.from(JSON.stringify({ ref: workspaceRef, k })).toString('base64')

export type OpenedCursor =
  | { kind: 'none' }
  /** Issued before cursors were sealed. Restart rather than refuse. */
  | { kind: 'legacy' }
  | { kind: 'ours'; k: unknown }

/**
 * Reads a cursor back, refusing one issued by a different deployment.
 *
 * Two shapes predate sealing — a bare sort key from the change feed, and a
 * base64'd `LastEvaluatedKey` — and both are indistinguishable from a corrupt
 * value. Neither is refused: a caller holding one has done nothing wrong, and
 * restarting a listing costs a page where an error costs the call.
 */
export const openCursor = (
  workspaceRef: string,
  cursor: string | null | undefined,
): OpenedCursor => {
  if (!cursor) return { kind: 'none' }

  // Anything without the mark predates sealing: a bare sort key, or a base64'd
  // `LastEvaluatedKey`.
  if (!cursor.startsWith(SEAL)) return { kind: 'legacy' }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(SEAL.length), 'base64').toString('utf8'))
  } catch {
    return { kind: 'legacy' }
  }

  if (typeof parsed !== 'object' || parsed === null) return { kind: 'legacy' }
  const envelope = parsed as { ref?: unknown; k?: unknown }
  if (typeof envelope.ref !== 'string' || !('k' in envelope)) return { kind: 'legacy' }

  if (envelope.ref !== workspaceRef) {
    throw new Error(
      'this cursor was issued by a different alayashiki; pass back the one this workspace gave you',
    )
  }
  return { kind: 'ours', k: envelope.k }
}

/** How many projects one workspace may name, after normalising and deduping. */
export const MAX_PROJECT_SCOPE = 50
const MAX_PROJECT_NAME_LENGTH = 64

/**
 * The projects a workspace declares it covers.
 *
 * Deliberately stricter than `normalizeTags`, which drops anything that trims
 * to nothing. That leniency is right for tags a caller writes freely and wrong
 * here, where **an empty list means "everything"**: `[""]` normalising to `[]`
 * would silently widen a workspace's scope to all work because an admin left a
 * blank row in a form. Only an empty list on the way in means everything;
 * anything that arrives non-empty and normalises to nothing is refused.
 */
export const normalizeProjectScope = (scope: readonly string[]): string[] => {
  if (scope.length === 0) return []

  const projects: string[] = []
  for (const raw of scope) {
    // Checked before `normalizeTagValue` turns whitespace into `-`: a name is
    // printed on the `Covers:` line, so a line break or other control
    // character is refused rather than quietly turned into a hyphen (#113).
    // An ordinary space still becomes `-`.
    if (breaksLine(raw)) {
      throw new Error('a project name is one line: it may not contain a line break, a tab or another control character')
    }
    const trimmed = raw.trim()
    const bare = trimmed.startsWith('project:') ? trimmed.slice('project:'.length).trim() : trimmed

    // The argument is a project scope, so a tag from another namespace is not
    // something to quietly store under a name that would misdescribe it.
    if (bare.includes(':')) {
      throw new Error(`a project scope names projects, not ${bare.split(':')[0]}: tags`)
    }

    const normalized = normalizeTagValue(bare)
    if (normalized === '') {
      throw new Error('a project scope may not contain an empty name; leave the list empty to cover all work')
    }
    if (normalized.length > MAX_PROJECT_NAME_LENGTH) {
      throw new Error(`a project name may be at most ${MAX_PROJECT_NAME_LENGTH} characters`)
    }
    if (!projects.includes(normalized)) projects.push(normalized)
  }

  if (projects.length > MAX_PROJECT_SCOPE) {
    throw new Error(`a workspace may name at most ${MAX_PROJECT_SCOPE} projects`)
  }
  return projects
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/** The one field name the block travels under, from the resolver to the wire. */
export const LATELY_FIELD = 'lately'

/**
 * Whether this caller has any other window on the workspace.
 *
 * The block exists for one reason: a client with no session hook is oriented
 * once, at `initialize`, and then has no route at all to what other agents did.
 * That is an agent. A person on the web has the page listings — this same
 * information, presented properly, whenever they want it — so the answer to a
 * write is not where they should meet it, and the reads that build it are spent
 * on a field their screen never renders.
 *
 * So the question is not "did the document ask" but "is this answer the only
 * window this caller has". A Cognito session carries `sub` and is a person at a
 * screen; the MCP handler reaches this API under an IAM identity no browser can
 * obtain, and carries `userArn`. `requireMember` already turns on exactly that
 * distinction, and this is the same one.
 *
 * Phrased as "not a person" rather than "is an agent", which is the safe
 * direction: a caller this cannot place still gets the block, so a new door
 * arriving with an identity shape nobody anticipated is over-served rather than
 * silently cut off.
 */
export const latelyReachesCaller = (
  identity: { sub?: string; userArn?: string } | null | undefined,
): boolean => !identity?.sub

/**
 * The one argument name that says whether there is time for the block.
 *
 * An argument rather than a selection. The first attempt read
 * `info.selectionSetList`, and that field does not exist: this repository's
 * `a.handler.function(...)` becomes an `@function` directive, and the mapping
 * template the transformer generates builds a payload of exactly `typeName`,
 * `fieldName`, `arguments`, `identity`, `source`, `request` and `prev`. There
 * is no `info` in it and no way to put one there without owning the mapping.
 * So the gate read `undefined` on every call, answered "assemble", and the MCP
 * layer's decision reached nothing — while a test that injected `info` directly
 * agreed that it worked.
 *
 * `arguments` does arrive, and this repository already sends exactly this kind
 * of value that way: `actorId` is a value the MCP layer supplies and the schema
 * declares, for the same reason — the resolver cannot work it out for itself.
 */
export const LATELY_ARGUMENT = 'withLately'

/**
 * Whether the caller wants the block, from the arguments it actually sent.
 *
 * Absent means yes, and that is deliberate: only an explicit `false` declines.
 * Every caller that does not know about this — the web UI, an older client, a
 * test driving a resolver directly — is served rather than silently cut off,
 * which is the same direction every other gate here leans.
 */
export const wantsLately = (args: unknown): boolean => {
  const record = asRecord(args)
  return record?.[LATELY_ARGUMENT] !== false
}

const carriesBlock = (record: Record<string, unknown>): boolean =>
  record[LATELY_FIELD] !== undefined && record[LATELY_FIELD] !== null

/**
 * The same answer with the block taken off, for when the payload cannot carry it.
 *
 * **It is inside the root field, not beside it.** A tool's value is what
 * AppSync put in `payload.data` — `{ createObject: { objectId, revisionId,
 * lately } }` — so a rule that looked at the top level found no `lately` on any
 * real answer and reported "nothing to drop" every single time. The guarantee
 * this function exists for was therefore false in production while every test
 * agreed it held, because the tests handed it the shape it was looking for.
 *
 * So both levels, and every root field rather than an assumed one: a document
 * here names one, but nothing in the shape says so, and a rule that assumed it
 * would be wrong in exactly the silent way this one already was.
 *
 * Returns nothing when there was nothing to take off, which is what tells the
 * caller that dropping it would not help — the answer is over the ceiling on
 * its own, and that is a different problem with a different reply. A `lately`
 * that came back null counts as nothing to take off, for the same reason.
 *
 * What this guarantees is the whole point of the block being optional: it can
 * never cost a caller the confirmation of a write that already happened.
 */
export const withoutLately = (value: unknown): Record<string, unknown> | undefined => {
  const record = asRecord(value)
  if (!record) return undefined

  let dropped = false
  const rest: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(record)) {
    if (key === LATELY_FIELD && carriesBlock(record)) {
      dropped = true
      continue
    }
    const nested = asRecord(inner)
    if (nested && carriesBlock(nested)) {
      const kept = { ...nested }
      delete kept[LATELY_FIELD]
      rest[key] = kept
      dropped = true
      continue
    }
    rest[key] = inner
  }
  return dropped ? rest : undefined
}

/**
 * The fields that carry the news (#123 §2): what has happened here lately, and
 * the keywords in use, riding on an answer an agent was already going to read.
 *
 * Page fields only. The object fields carried a block of their own until the
 * MCP tools moved onto pages (#127 §7-5); since then nothing but the web UI
 * reaches them, and a person at a screen is never sent one
 * (`latelyReachesCaller`), so assembling it there would be reads nobody reads.
 * Every gate in front of it — who the caller is, `withLately`, the deadline,
 * the byte cap, and the MCP layer dropping it when a payload cannot carry it —
 * is the one the object block had.
 *
 * Named by resolver field rather than by tool, because the resolver is what
 * assembles it. The tool layer's job is to ask for it in its selection, and the
 * test that ties the two together reads this list.
 *
 * The writes an agent makes while working, and `pagesLinking`, which is the
 * search an agent makes before working, as `findContext` was. Deleting is out,
 * as `deleteObject` is: nobody reads on from the answer to a delete. Reads of
 * one page, the listings and the feed are out for the reasons the object ones
 * are, and seeding is not a call anybody makes to hear anything.
 */
export const PAGE_FIELDS_CARRYING_LATELY = [
  'commentOnPage',
  'pagesLinking',
  'setCommentStatus',
  'setPageStatus',
  'writePage',
] as const

export const carriesLately = (fieldName: string): boolean =>
  (PAGE_FIELDS_CARRYING_LATELY as readonly string[]).includes(fieldName)

/**
 * Why a block that should have arrived did not (#150). One sentence each,
 * because the agent reading it needs to know only that the news was dropped and
 * not that nothing happened — not the arithmetic that dropped it.
 */
export const LATELY_MISSING_NO_TIME = 'not read: this batch had no time left to wait for the news'
export const LATELY_MISSING_SIZE =
  'dropped: carrying it would have put the response over its size limit'
/**
 * The resolver's null, which is three things the MCP layer cannot tell apart:
 * out of time, a read that failed, or nothing to report. Saying all three is
 * the honest reply; picking one would be a guess dressed as a fact.
 */
export const LATELY_MISSING_NOT_READ =
  'not sent: the server did not read it in time, could not read it, or had nothing to report'

/** Where the same news is, for the agent that was told it did not get it. */
export const LATELY_MISSING_READ_WITH =
  'list_pages with list: recent lists the recent changes, deletions included, and list_keywords the vocabulary'

/**
 * The same answer with a note where the block should have been, so that a
 * dropped block is not read as a quiet workspace (#150).
 *
 * The instructions say nothing sends the block twice, and an agent that took a
 * missing one for "nothing new" has no reason to go and look. The block may
 * still be dropped — #12 settled that it gives way before a write's
 * confirmation does — but not silently.
 *
 * Root fields only, and only those that carry the block. `withoutLately` reads
 * a flat record too, because there the block's presence is the evidence; here
 * the evidence is its absence, and a flat record has no field name to say it
 * should have had one. Keying off `carriesLately` is what keeps `read_page` and
 * every other answer that never carried a block exactly as it was.
 *
 * Returns nothing when there is nothing to note: no carrying root field, or a
 * block that did arrive.
 */
export const withLatelyMissing = (
  value: unknown,
  reason: string,
): Record<string, unknown> | undefined => {
  const record = asRecord(value)
  if (!record) return undefined

  let noted = false
  const rest: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(record)) {
    const nested = asRecord(inner)
    if (nested && carriesLately(key) && !carriesBlock(nested)) {
      rest[key] = {
        ...nested,
        [LATELY_FIELD]: { missing: reason, readWith: LATELY_MISSING_READ_WITH },
      }
      noted = true
      continue
    }
    rest[key] = inner
  }
  return noted ? rest : undefined
}

/** One page in the news: what changed, and the id that opens it. */
export type PageLatelyRow = {
  pageId: string
  type: string
  title: string
  /** An issue's number, so it can be named as `#n`. Absent on a document. */
  issueNumber?: number
  status: string
  snippet?: string
  updatedAt: string
}

/** A keyword in use, and how many pages link it. */
export type KeywordUse = { keyword: string; count: number }

export type PageLately = {
  readWith: string
  recent: PageLatelyRow[]
  /** Whether `recent` is short for a reason other than a quiet workspace, as in `Lately`. */
  cutShort: boolean
  /** Most recently linked first. Absent when it could not be read or did not fit; empty when none are in use. */
  vocabulary?: KeywordUse[]
}

export const PAGE_LATELY_READ_WITH =
  'what others changed here, not what you asked for: open one with read_page and the pageId on ' +
  'its row, and get_updates for the rest'

/**
 * Whether a row of `Page.byWorkspaceUpdated` belongs in the block.
 *
 * Every page is news except a deleted one: a tombstone is a page that is no
 * longer there to open. The feed keeps tombstones, because a reader keeping up
 * has to hear of removals; a glance at what is happening does not.
 */
export const pageBelongsInLately = (page: { deletedAt?: unknown }): boolean => !page.deletedAt

/**
 * The page block, packed to a byte cap: rows first, then as many keywords as fit.
 *
 * The same order and the same rules as `packLately`, for the same reasons —
 * rows are the part that changes and a row dropped has no second chance; a row
 * that does not fit ends the list rather than being skipped; nothing at all
 * comes back as nothing. The vocabulary is one flat list rather than grouped by
 * namespace, because `KeywordStat.byRecentUse` already orders it by when each
 * keyword was last linked, which is the order a writer choosing a word wants.
 */
export const packPageLately = (input: {
  rows: readonly PageLatelyRow[]
  vocabulary?: readonly KeywordUse[]
  cutShort?: boolean
  shown: number
  snippetBytes: number
  cap: number
}): PageLately | undefined => {
  const block: PageLately = { readWith: PAGE_LATELY_READ_WITH, recent: [], cutShort: Boolean(input.cutShort) }
  const overCap = () => utf8ByteLength(JSON.stringify(block)) > input.cap
  if (overCap()) return undefined

  for (const row of input.rows.slice(0, input.shown)) {
    block.recent.push({
      ...row,
      ...(row.snippet === undefined ? {} : { snippet: clampBytes(row.snippet, input.snippetBytes) }),
    })
    if (overCap()) {
      block.recent.pop()
      block.cutShort = true
      break
    }
  }

  if (input.vocabulary) {
    const keywords: KeywordUse[] = []
    block.vocabulary = keywords
    if (overCap()) {
      delete block.vocabulary
    } else {
      for (const use of input.vocabulary) {
        keywords.push(use)
        if (overCap()) {
          keywords.pop()
          break
        }
      }
      // Answered and empty is a fact; cut to nothing by the cap is not, and
      // says so by being absent.
      if (keywords.length === 0 && input.vocabulary.length > 0) delete block.vocabulary
    }
  }

  if (block.recent.length === 0 && block.vocabulary === undefined) return undefined
  return block
}

/**
 * Whether there is time to ask for the block, given what the rest of the
 * request still has to do.
 *
 * A deadline on one fetch bounds one fetch. It does not bound twenty of them:
 * an MCP batch answers up to twenty requests in sequence inside one Lambda, and
 * each waiting its own deadline for the news spends the whole invocation on
 * waiting alone. Every write commits, every block is correctly omitted, and the
 * batch still never returns — which is the same loss the per-call deadline was
 * added to prevent, arriving by a route the per-call deadline cannot see.
 *
 * So the batch keeps the clock. Asked once per request against the time that is
 * actually left, so it self-corrects: a few slow calls at the front make it
 * stop asking for the rest, and a fast batch never stops at all.
 *
 * The reserve is what the remaining calls need *without* the news, plus the
 * reply. `callsLeft` counts this one.
 */
export const latelyAffordable = (input: {
  msLeft: number
  callsLeft: number
  deadlineMs: number
  perCallMs: number
  replyMs: number
}): boolean =>
  input.msLeft - input.deadlineMs >= input.callsLeft * input.perCallMs + input.replyMs

/**
 * How long the fetch may take, given the constant and the time it really has.
 *
 * The smaller of the two. A constant alone is an assumption about how much of
 * the invocation is left, and a resolver reached near the end of one has less
 * than it thinks. Never negative: no time is no time, and the caller reads that
 * as "do not ask at all".
 */
export const latelyDeadline = (input: { msLeft: number; cap: number; reserve: number }): number =>
  Math.max(0, Math.min(input.cap, input.msLeft - input.reserve))

/** The languages the UI is written in. */
export const SUPPORTED_LOCALES = ['en', 'ja'] as const
export type Locale = (typeof SUPPORTED_LOCALES)[number]

/** A locale a mutation argument claims, checked against what the UI actually has. */
export const validateLocale = (value: string): Locale => {
  if (!(SUPPORTED_LOCALES as readonly string[]).includes(value)) {
    throw new Error(`locale must be one of ${SUPPORTED_LOCALES.join(', ')}; got ${JSON.stringify(value)}`)
  }
  return value as Locale
}

/** The longest display name, in characters (code points, so an emoji is one). */
export const MAX_DISPLAY_NAME_LENGTH = 64
/** And in UTF-8 bytes, which is what a row and a byline actually carry. */
export const MAX_DISPLAY_NAME_BYTES = 128

/**
 * What is wrong with a display name, as a kind rather than a sentence, or
 * undefined when nothing is (#157).
 *
 * The server refuses with `validateDisplayName`'s English and the account
 * screen says the same kind in the reader's language, from one check, so the
 * two can never disagree — the way `titleIssue` serves a page title (#155).
 */
export type DisplayNameIssue =
  | { kind: 'lineBreak' }
  | { kind: 'tooLong'; length: number; max: number }
  | { kind: 'tooManyBytes'; bytes: number; max: number }

export const displayNameIssue = (value: string): DisplayNameIssue | undefined => {
  // A name is printed on one line of every byline. Checked before trimming, as
  // a label is, so a line break at either end is refused rather than quietly
  // dropped — the person sees what they typed was not what would be kept.
  if (breaksLine(value)) return { kind: 'lineBreak' }
  const name = value.trim()
  const length = [...name].length
  if (length > MAX_DISPLAY_NAME_LENGTH) return { kind: 'tooLong', length, max: MAX_DISPLAY_NAME_LENGTH }
  const bytes = utf8ByteLength(name)
  if (bytes > MAX_DISPLAY_NAME_BYTES) return { kind: 'tooManyBytes', bytes, max: MAX_DISPLAY_NAME_BYTES }
  return undefined
}

/**
 * A display name as it is stored: trimmed, or undefined when nothing is left,
 * which means the name is removed rather than kept as an empty string.
 */
export const validateDisplayName = (value: string): string | undefined => {
  const issue = displayNameIssue(value)
  if (issue?.kind === 'lineBreak') {
    throw new Error(
      'invalid display name: it is one line, and may not contain a line break, a tab or another control character',
    )
  }
  if (issue?.kind === 'tooLong') {
    throw new Error(`invalid display name: at most ${issue.max} characters; got ${issue.length}`)
  }
  if (issue?.kind === 'tooManyBytes') {
    throw new Error(`invalid display name: at most ${issue.max} bytes of UTF-8; got ${issue.bytes}`)
  }
  const name = value.trim()
  return name === '' ? undefined : name
}

type AcceptLanguageRange = {
  /** Lowercased, so `JA-jp` compares equal to `ja-JP`. */
  raw: string
  /** The part before the first `-`, lowercased: `ja-JP` has primary subtag `ja`. */
  primary: string
  q: number
  /** Position in the header, for breaking ties toward whichever was named first. */
  index: number
}

const parseAcceptLanguage = (header: string): AcceptLanguageRange[] => {
  const ranges: AcceptLanguageRange[] = []
  header.split(',').forEach((entry, index) => {
    const trimmed = entry.trim()
    if (trimmed === '') return

    const [tag, ...params] = trimmed.split(';').map((part) => part.trim())
    if (!tag) return

    let q = 1
    for (const param of params) {
      const match = /^q=(.*)$/i.exec(param)
      if (!match) continue
      const value = match[1]!.trim()
      // A `q` that does not parse is not a reason to drop the range; RFC 7231
      // treats a malformed value as if it were absent.
      const parsed = value === '' ? NaN : Number(value)
      q = Number.isFinite(parsed) ? parsed : 1
    }

    const raw = tag.toLowerCase()
    ranges.push({ raw, primary: raw.split('-')[0]!, q, index })
  })
  return ranges
}

/**
 * The locale to serve, from a browser's `Accept-Language` header.
 *
 * Each supported locale gets a quality: the highest `q` among ranges that name
 * it directly, or — only when none do — the highest `q` among `*` ranges. An
 * explicit `en;q=0` therefore excludes English even when a wildcard is present,
 * because the range named it; a locale nobody mentioned falls through to the
 * wildcard instead. The winner is the highest quality above zero, ties broken
 * by whichever range contributed it appearing earliest in the header. Nothing
 * qualifying — an empty header, none supported, or everything explicitly
 * zeroed — serves `en`, since the UI has to render something.
 */
export const localeFromAcceptLanguage = (header: string | null | undefined): Locale => {
  if (!header) return 'en'
  const ranges = parseAcceptLanguage(header)

  let winner: { locale: Locale; quality: number; index: number } | undefined

  for (const locale of SUPPORTED_LOCALES) {
    const named = ranges.filter((range) => range.primary === locale)
    const pool = named.length > 0 ? named : ranges.filter((range) => range.raw === '*')
    if (pool.length === 0) continue

    const quality = Math.max(...pool.map((range) => range.q))
    if (quality <= 0) continue

    const index = Math.min(...pool.filter((range) => range.q === quality).map((range) => range.index))
    if (!winner || quality > winner.quality || (quality === winner.quality && index < winner.index)) {
      winner = { locale, quality, index }
    }
  }

  return winner?.locale ?? 'en'
}

const MAX_LABEL_LENGTH = 64

/**
 * What an admin is allowed to say this workspace is.
 *
 * Kept whole rather than validated field by field, because the three are read
 * as a set: the placement advice asks purpose and scope together, and a
 * half-applied description would answer with something nobody meant.
 */
export const validateWorkspaceDescription = (input: {
  label: string
  purpose: string
  projectScope: readonly string[]
}): { label: string; purpose: string; projectScope: string[] } => {
  // The label is printed on one line of every connection's instructions and in
  // the client's own server list, so it is held to the rule a page title is
  // (#113): U+0085, U+2028 and U+2029 end a line as well as CR and LF do.
  // Checked before trimming, as a title is, so a line break at either end is
  // refused rather than quietly dropped.
  if (breaksLine(input.label)) {
    throw new Error('a label is one line: it may not contain a line break, a tab or another control character')
  }
  const label = input.label.trim()
  if (label === '' || label.length > MAX_LABEL_LENGTH) {
    throw new Error(`a label is 1 to ${MAX_LABEL_LENGTH} characters`)
  }
  if (breaksLine(label)) {
    throw new Error('a label is one line: it may not contain a line break, a tab or another control character')
  }

  if (!(WORKSPACE_PURPOSES as readonly string[]).includes(input.purpose)) {
    throw new Error(`purpose must be one of ${WORKSPACE_PURPOSES.join(', ')}`)
  }

  const projectScope = normalizeProjectScope(input.projectScope)
  const bytes = descriptionBytes({ label, projectScope })
  if (bytes > MAX_WORKSPACE_DESCRIPTION_BYTES) {
    throw new Error(
      `the label and the projects together are ${bytes} bytes of UTF-8, and at most ` +
        `${MAX_WORKSPACE_DESCRIPTION_BYTES} fit in what every session is told. Shorten the names, ` +
        'or name fewer projects.',
    )
  }
  return { label, purpose: input.purpose, projectScope }
}

/**
 * What a workspace's description costs the payload every session is handed.
 *
 * Label and scope, and nothing else: those are the two an admin types, and the
 * rest of the identity block is fixed text this deployment wrote. Counted in
 * UTF-8 bytes because that is what a Japanese scope is three times as many of
 * as a character count would suggest.
 */
export const descriptionBytes = (input: {
  label?: string | null
  projectScope?: readonly string[] | null
}): number =>
  utf8ByteLength(input.label ?? '') +
  (input.projectScope ?? []).reduce((total, project) => total + utf8ByteLength(project), 0)

/**
 * Whether a workspace's description is too large to be shown in full.
 *
 * Rows written before the limit existed can be over it, and there is no honest
 * way to shorten one: an agent decides where a record belongs by reading which
 * projects this workspace covers, and a truncated list makes that undecidable
 * for the projects it drops — silently, and in the direction that misfiles
 * things. So an oversize description is not shown at all, and everything that
 * would have been decided from it is referred to a person.
 *
 * One predicate, used by both the instructions and the placement advice, so the
 * two cannot disagree about which workspaces are in this state.
 */
export const descriptionOversize = (input: {
  label?: string | null
  projectScope?: readonly string[] | null
}): boolean => descriptionBytes(input) > MAX_WORKSPACE_DESCRIPTION_BYTES

/**
 * Whether some project in the scope cannot be printed as exactly what it is.
 *
 * A name an admin saves now is one line with no runs of space (#113), but an
 * archive keeps what an earlier version stored. Folding such a name onto one
 * line, or cutting it short, prints a different name — and a scope that names
 * a project this workspace does not hold, or misses one it does, misfiles work
 * as surely as a trimmed list does. So it is treated as `descriptionOversize`
 * is: not shown, and what it would have decided is referred to a person.
 */
export const scopeUnshowable = (input: { projectScope?: readonly string[] | null }): boolean =>
  (input.projectScope ?? []).some((project) => breaksLine(project) || project !== project.trim() || /\s{2,}/.test(project))

/**
 * How many people are in a workspace, as far as anyone was able to find out.
 *
 * `complete: false` means *at least* `count` — a floor, never a ceiling. The
 * whole value being absent means the number is unknown, which is a third thing
 * again: not zero, not one, and not a small number.
 */
export type MemberCount = { count: number; complete: boolean }

/**
 * The number of members, in words, or nothing when there are no words for it.
 *
 * Nothing is what an unknown count renders as. Every alternative is a claim:
 * "0 people" and "unknown" both read as facts about the workspace, and the
 * first of them is a fact that is false. The line above it already says what
 * the workspace is kept for, and it says it correctly without this.
 *
 * An incomplete count is said as the floor it is. This is the rule
 * `descriptionOversize` is already built on, one size smaller: a number that
 * stopped early looks exactly like a number that finished, so it has to carry
 * the word that says which it is or it will be read as the other. An incomplete
 * zero has no floor worth saying — "at least 0 people" is true of every
 * workspace there has ever been — so it renders as nothing too.
 *
 * One function for the instructions and for the settings screen, because two
 * spellings of "at least" is how one of them comes to say "2 people" about a
 * count that only knows there are two or more.
 */
export const memberCountPhrase = (
  members: MemberCount | null | undefined,
): string | undefined => {
  if (!members) return undefined
  const { count, complete } = members
  if (!complete && count === 0) return undefined
  const people = count === 1 ? '1 person' : `${count} people`
  return complete ? people : `at least ${people}`
}

/**
 * Whether the number of members contradicts what the workspace says it is for.
 *
 * `personal` with two or more people in it is very nearly always a mistake —
 * either the purpose was never updated when somebody else was let in, or
 * somebody was let in who was not meant to be. Both are worth saying out loud,
 * and neither is worth refusing a save over: this reads what is true today and
 * the person may be about to fix it in the other direction.
 *
 * An incomplete count still answers, because its floor is a floor: two or more
 * *at least* two is two or more. An unknown count answers `false` — there is
 * nothing to contradict anything with, and a warning raised by a failed query
 * teaches people to ignore warnings.
 */
export const membersContradictPurpose = (
  purpose: string | null | undefined,
  members: MemberCount | null | undefined,
): boolean => {
  if (purpose !== 'personal') return false
  if (!members) return false
  return members.count >= 2
}

/**
 * The scope a settings form means, from the text somebody typed.
 *
 * An empty scope means "all work", so this must never turn typed characters
 * into one: a box holding only spaces means somebody meant to type a name, and
 * silently reading it as "everything" is the widening this whole path exists to
 * prevent. Only a box with nothing in it is empty.
 *
 * Trailing *empty* lines are dropped, because a newline at the end of a
 * textarea produces one nobody typed. Whitespace is not empty: a line of
 * spaces is characters somebody put there, and it goes to the server to be
 * refused, as does a blank line between two names.
 */
export const scopeFromForm = (text: string): string[] => {
  if (text === '') return []
  const lines = text.split('\n')
  // Only a genuinely empty last line is dropped, and only because a newline at
  // the end of a textarea produces one that nobody typed. A line of spaces is
  // characters somebody put there, so it travels and is refused — dropping it
  // would be the same silent correction, one step smaller.
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
