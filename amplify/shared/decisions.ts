/**
 * The decisions the handlers make before they touch the database.
 *
 * They live here rather than inline because they are the parts most worth
 * testing: each one is a rule a review found broken at least once, and none of
 * them needs AWS to be exercised.
 */

import {
  ANCHOR_NAMESPACES,
  CONTEXT_DEFAULT_KINDS,
  CONTEXT_KINDS,
  CONTEXT_TYPES,
  DEFAULT_TASK_STATUS,
  DURABLE_TYPES,
  EVENT_TYPE,
  LATELY_KINDS,
  MAX_CONTEXT_ANCHORS,
  MAX_TAGS_PER_OBJECT,
  MAX_TRANSACT_ACTIONS,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
  MIXED_ANSWER_FILE_LIMIT,
  OBJECT_KINDS,
  TASK_STATUSES,
  TITLE_SEARCH_DEFAULT_KINDS,
  WORKSPACE_PURPOSES,
} from './constants'
import type { ContextKind, ObjectKind } from './constants'
import { clampBytes, utf8ByteLength } from './content'
import { breaksLine, finishedByTag, normalizeName } from './keys'
import {
  TOPIC_NAMESPACE,
  isOverBroad,
  isRedundant,
  normalizeTagValue,
  similarity,
} from './vocabulary'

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
 * about somebody else's identity.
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
 * What a task's facet becomes after a partial update.
 *
 * An omitted field means unchanged. Treating it as "reset to the default" sent
 * finished tasks back to `todo` when someone edited only the title.
 */
export const isTaskStatus = (value: string): boolean =>
  (TASK_STATUSES as readonly string[]).includes(value)

/**
 * A due date is a day, and this is what makes that true rather than intended.
 *
 * Nothing checked it before, so any string at all was stored and concatenated
 * into `statusDueSk`. That is not a cosmetic problem: the sort key is compared
 * as bytes, and it only orders by date because every value in front of the
 * first `#` is the same length. One value a character longer or shorter puts
 * the whole partition in an order nobody chose.
 *
 * The calendar is checked as well as the shape, because a regular expression
 * has no opinion about February. `2026-02-30` is the right shape and is not a
 * day, and a task due on it is a task due never.
 */
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** The Gregorian rule, spelled out rather than inferred from `Date`. */
const daysInMonth = (year: number, month: number): number => {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

export const isCalendarDay = (value: string): boolean => {
  const match = DAY_PATTERN.exec(value)
  if (!match) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

/**
 * What a caller may store as a due date.
 *
 * Absent means "no date" on the way in and "unchanged" on an edit, and neither
 * is this function's business — only a value that is actually there is judged.
 * Two refusals rather than one, because a caller sending an instant and a
 * caller sending the thirtieth of February have made different mistakes and
 * only one of them is about the format.
 */
export const validateDueAt = (
  value: string | null | undefined,
): { ok: true } | { ok: false; reason: string } => {
  if (value === null || value === undefined) return { ok: true }
  if (!DAY_PATTERN.test(value)) {
    return {
      ok: false,
      reason:
        `dueAt is a calendar day, YYYY-MM-DD, not an instant: ${JSON.stringify(value)} is not ` +
        'that shape. A day is what a due date means, and an instant read in another zone is ' +
        'the day before.',
    }
  }
  if (!isCalendarDay(value)) {
    return { ok: false, reason: `there is no such day as ${value}` }
  }
  return { ok: true }
}

/**
 * What a `dueAt` written before the rule above can be read as.
 *
 * Only the migration asks this, and the answer it needs is not "what day is
 * this" but "is there a day this can only mean". Exact midnight UTC is the
 * form the web UI wrote — `new Date("2026-09-02")` — and its day is not in
 * question. Everything else is: the description said "ISO 8601", so
 * `2026-09-02T23:00:00-08:00` could be stored, and normalised it is the 3rd
 * while read as a wall-clock day it is the 2nd. Nothing recorded which was
 * meant, so nothing here guesses; each such value is named by what is wrong
 * with it and counted, and a person decides.
 */
export type DueAtReading =
  | { form: 'day'; day: string }
  | { form: 'midnight'; day: string }
  | { form: 'offset' | 'non-midnight' | 'impossible' | 'unreadable' }

/** Exactly midnight, exactly UTC. A trailing `+00:00` is an offset and is not this. */
const MIDNIGHT_UTC = /^(\d{4}-\d{2}-\d{2})T00:00:00(\.0+)?Z$/
const INSTANT = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/

export const readLegacyDueAt = (value: string): DueAtReading => {
  if (DAY_PATTERN.test(value)) {
    return isCalendarDay(value) ? { form: 'day', day: value } : { form: 'impossible' }
  }

  const instant = INSTANT.exec(value)
  if (!instant) return { form: 'unreadable' }
  // Asked before the clock, so a value that names no day is reported as that
  // rather than as whatever else is also wrong with it.
  if (!isCalendarDay(instant[1] ?? '')) return { form: 'impossible' }

  const midnight = MIDNIGHT_UTC.exec(value)
  if (midnight) return { form: 'midnight', day: String(midnight[1]) }
  return { form: instant[3] === 'Z' ? 'non-midnight' : 'offset' }
}

/**
 * A due date on its way into a facet, asked the migration's own question.
 *
 * Every write of a task facet rewrites the whole of it, and three of the four
 * doors carry a date through that they read rather than one a caller gave —
 * `updateObject` when the argument is omitted, and `transitionTask` for a
 * `clarify_task` that names no date, a `claim_task`, a `complete_task` or a
 * `block_task`. `validateDueAt` never sees those, because they were not given.
 *
 * Which is how a converted row goes back. A writer reads the facet, the
 * migration converts it and raises its flag, the writer's transaction commits —
 * and the instant is stored again. The revision compare-and-swap does not catch
 * it: the migration writes `TaskFacet` and moves no revision, so there is
 * nothing for the writer's condition to disagree with. Nor does retiring the old
 * writers help, because this is a current one racing the migration. The
 * campaign's whole claim — the flag is up, therefore every due date is a day —
 * would be false with nothing saying so.
 *
 * So the writer converts what the migration would have converted, at the one
 * place every facet is built. Exact midnight UTC becomes its day; a day stays
 * as it is; and everything else is written back **untouched**, because those are
 * exactly the values nobody has decided the meaning of. Left alone they stay
 * counted, and the flag stays down until a person settles them. One rule, one
 * implementation, asked on both sides.
 */
export const storedDueAt = (value: string | null | undefined): string | undefined => {
  if (value === null || value === undefined) return undefined
  const reading = readLegacyDueAt(value)
  return reading.form === 'midnight' ? reading.day : value
}

export const mergedTaskFacet = (
  existing: { status?: unknown; dueAt?: unknown; priority?: unknown } | undefined,
  update: { status?: string | null; dueAt?: string | null; priority?: number | null },
): { status: string; dueAt?: string; priority?: number } => ({
  status: update.status ?? (existing?.status as string | undefined) ?? DEFAULT_TASK_STATUS,
  dueAt: update.dueAt ?? (existing?.dueAt as string | undefined),
  priority: update.priority ?? (existing?.priority as number | undefined),
})

/**
 * Which existing findings a new one replaces.
 *
 * Same anchors, same type and **same subject**. The first two were once the
 * whole test, and a project with two decisions about different things had one
 * of them retired the moment the other was written — observed twice, on a
 * decision nobody was editing. Two records sharing a project are filed
 * together, which is not the same as being about the same thing.
 *
 * A finding carrying no subject is never retired automatically. Those predate
 * the field, and guessing at what they were about is how the fault happened in
 * the first place; the reply names them instead, and the caller decides.
 *
 * The lookup unions its anchors, which is right for reading and wrong here: a
 * finding about one anchor is not replaced by one about that anchor and
 * another. Only something covering every anchor is a candidate at all.
 */
export const SUBJECT_PREFIX = 'subject:'

export const findingsToSupersede = <T extends { status: string; tags: string[] }>(
  candidates: readonly T[],
  anchors: readonly string[],
  subject: string,
): { superseded: T[]; unclaimed: T[] } => {
  const sameAnchors = candidates.filter(
    (item) => item.status === 'current' && anchors.every((anchor) => item.tags.includes(anchor)),
  )
  const tag = `${SUBJECT_PREFIX}${normalizeTagValue(subject)}`

  return {
    superseded: sameAnchors.filter((item) => item.tags.includes(tag)),
    // Same anchors, no subject of their own: possibly the same thing, and not
    // something to decide on somebody's behalf.
    unclaimed: sameAnchors.filter(
      (item) => !item.tags.some((existing) => existing.startsWith(SUBJECT_PREFIX)),
    ),
  }
}

/**
 * Whether an uploaded object may be committed.
 *
 * A missing checksum fails: treating absent as acceptable would admit bytes S3
 * never verified, which is the case the declared checksum exists to catch.
 *
 * A `Content-Encoding` fails, and it fails before the size is even compared,
 * because it is what makes the comparison meaningless. The presigned PUT signs
 * the checksum, the length and the content type; anything else the uploader adds
 * is stored as metadata regardless, and the commit's copy carries it across. S3
 * then reports the stored length and hands the stored bytes to a client that
 * decodes them — so `size` would be one number to this check and another to
 * every reader, and a few kilobytes on the wire would become as much memory as
 * the uploader cared to arrange. The bytes recorded here have to be the bytes a
 * reader gets.
 */
export const uploadMatchesDeclaration = (
  head: {
    ContentLength?: number
    ChecksumSHA256?: string
    VersionId?: string
    ContentEncoding?: string
  },
  declared: { size: number; checksumSha256: string },
): { ok: true } | { ok: false; reason: string } => {
  if (!head.VersionId) return { ok: false, reason: 'the bucket is not versioned' }
  if (head.ContentEncoding) {
    return {
      ok: false,
      reason:
        `these bytes carry Content-Encoding: ${head.ContentEncoding}, so their recorded length ` +
        'would not be the length a reader gets; upload them as they are',
    }
  }
  if (Number(head.ContentLength) !== declared.size) {
    return { ok: false, reason: 'the uploaded size does not match what was declared' }
  }
  if (!head.ChecksumSHA256) return { ok: false, reason: 'S3 returned no checksum for these bytes' }
  if (head.ChecksumSHA256 !== declared.checksumSha256) {
    return { ok: false, reason: 'the uploaded checksum does not match what was declared' }
  }
  return { ok: true }
}

/**
 * A finding has to be one of the kinds worth carrying forward, and has to be findable.
 *
 * The anchors arrive **already normalised and deduplicated** — `normalizeTags`
 * is what the tags are stored through, and a rule applied to what somebody typed
 * is a rule about a string nothing is filed under. That also settles the cap: a
 * caller passing the same anchor twice is one anchor, not two, and would
 * otherwise be refused for a repetition that costs nothing.
 *
 * Four things are checked, and only the first is about what this door is for
 * rather than about what the index needs.
 *
 * The **type** — every type that says what is true now, and `progress` is the
 * one that does not. `suggest_tags` recommends it, so an agent that followed
 * the recommendation arrives here with it, and being told "type must be one of"
 * a list of ten would read as the vocabulary disagreeing with itself. It is not
 * a disagreement but a fork in the road: a finding is one living document per
 * subject, revised, and a log is a sequence appended to and never revised, so
 * there are two doors and this is the wrong one. The refusal names the other.
 *
 * The **namespace** — this function's own error message has promised `repo:`,
 * `url:` or `project:` since it was written and has never checked it. It has to
 * be checked now: those tags are what `FindingCurrent` is partitioned by, so a
 * finding anchored on anything else would carry no row for that anchor and
 * would be neither found nor retired by the next finding about the same thing.
 *
 * The **cap** — `find_context` has refused more than `MAX_CONTEXT_ANCHORS`
 * since it was written while this door had no limit at all, which is backwards:
 * retirement costs one strongly consistent query per anchor and one row per
 * anchor in a transaction with a hard action limit, and reading costs one
 * stream per anchor. The same number bounds both.
 */
export const validateFinding = (
  type: string,
  anchors: readonly string[],
): { ok: true } | { ok: false; reason: string } => {
  if (type === EVENT_TYPE) {
    return {
      ok: false,
      reason:
        `${EVENT_TYPE} is what happened rather than what is true now, so it belongs to ` +
        'record_progress: that appends to the one work log for a project, where this would ' +
        'write a document claiming to retire the step before it',
    }
  }
  if (!(DURABLE_TYPES as readonly string[]).includes(type)) {
    return { ok: false, reason: `type must be one of: ${DURABLE_TYPES.join(', ')}` }
  }
  if (anchors.length === 0) {
    return { ok: false, reason: 'at least one anchor is required (repo:, url: or project:)' }
  }
  const foreign = anchors.filter(
    (anchor) => !ANCHOR_NAMESPACES.some((namespace) => anchor.startsWith(namespace)),
  )
  if (foreign.length > 0) {
    return {
      ok: false,
      reason:
        `an anchor has to name where the work is: ${ANCHOR_NAMESPACES.join(' ')} — ` +
        `${foreign.join(', ')} ${foreign.length === 1 ? 'does' : 'do'} not`,
    }
  }
  if (anchors.length > MAX_CONTEXT_ANCHORS) {
    return {
      ok: false,
      reason: `at most ${MAX_CONTEXT_ANCHORS} anchors: ${anchors.length} distinct ones were given`,
    }
  }
  return { ok: true }
}

/**
 * The `FindingCurrent` rows an object's tags claim, read off the tags alone.
 *
 * This is the whole membership rule, in one place, so that every door that can
 * change an object's tags reaches the same answer. There is no second spelling
 * of "is this a current finding": `record_finding`, `create_object`,
 * `update_object`, `retag` and `delete_object` all end up in one of three
 * transactions, and all three ask this.
 *
 * Four conditions, and each of them is a reason a row would otherwise be wrong.
 * A **note** — findings are notes, and a task tagged `type:decision` is somebody
 * filing a task, not a finding to be retired. **`status:current`** — the tags
 * and the index have to say the same thing, and this is the tag that says it.
 * A **durable type** — every kind `record_finding` writes, which is every type
 * in the vocabulary except `progress`: a log is appended to and never revised,
 * so a row claiming one is the current record about a project would have the
 * next entry retire the thread it belongs to. The status above already keeps a
 * log out, since `appendToLog` writes no `status:current`; this is the second
 * lock on the same door, and it is the one that holds if somebody ever tags a
 * log by hand. And at least one **anchor**, because a finding nothing is filed
 * under cannot be found again whatever else is true of it.
 *
 * The subject is the one that may be missing. Findings written before the field
 * existed carry none, and they are filed under the empty subject rather than
 * left out: they are what `mayReplace` names, and a reply cannot name what
 * nothing recorded.
 *
 * **More than one `subject:` tag is a deliberate change of behaviour.** The
 * search this replaces tested `tags.includes(subject:x)`, so a note carrying
 * two was retired by a finding about *either* of them. A partition cannot hold
 * a row under both without the two answering for each other — retire it under
 * one and the other row stays, naming a note that is no longer current — so one
 * has to be chosen, and it is the smallest. Chosen rather than taken first,
 * because "first" is whatever order a query returned the tags in, and a rule
 * that depends on that is a rule nobody can predict. `record_finding` writes
 * exactly one, so this only ever decides for a note assembled by hand.
 *
 * Pure, and returning rather than throwing. Whether the count is affordable is
 * a question about a transaction, and it is asked where the transaction is
 * built; the backfill has no transaction to bound and writes whatever it finds.
 */
export type FindingKey = { anchor: string; type: string; subject: string }

export const findingKeysOf = (kind: string, tags: readonly string[]): FindingKey[] => {
  if (kind !== 'note') return []
  if (!tags.includes('status:current')) return []

  // No early exit for "no type" or "no anchor": the product below is empty
  // whenever either side is, and a guard that cannot change an answer is a
  // guard nothing can be tested against.
  const types = DURABLE_TYPES.filter((type) => tags.includes(`type:${type}`))
  const anchors = tags.filter((tag) =>
    ANCHOR_NAMESPACES.some((namespace) => tag.startsWith(namespace)),
  )

  const subjects = tags
    .filter((tag) => tag.startsWith(SUBJECT_PREFIX))
    .map((tag) => tag.slice(SUBJECT_PREFIX.length))
    .sort()
  const subject = subjects[0] ?? ''

  return anchors.flatMap((anchor) => types.map((type) => ({ anchor, type, subject })))
}

/**
 * What a write about an object costs beyond one action per tag row and one per
 * index row.
 *
 * Counted rather than guessed, from the largest of the three transactions that
 * carry index rows — a retirement. It writes the new revision, updates the
 * object, and writes the one action a body kept in S3 needs; then, on top of
 * rewriting every surviving tag row, it adds `status:superseded` and the
 * backlink and deletes `status:current`. Three plus two.
 *
 * A delete is smaller by one — the tombstone's revision, the object, the one
 * action a body spilled to the bucket needs, and the vocabulary job it opens —
 * and a create smaller again, so bounding by this one bounds all three.
 */
export const FINDING_WRITE_OVERHEAD = 5

/**
 * How many actions the heaviest write about this object would take.
 *
 * The tag count is floored at `MAX_TAGS_PER_OBJECT`, not taken as it stands.
 * A note indexed while it carries eight tags may be edited up to forty
 * afterwards, and the transaction that does it would then be the one that
 * cannot fit — after the index rows are already there and the only ways out are
 * writes of the same size. What is bounded has to be what the object may
 * *become*, not what it happens to be while the backfill is looking at it.
 */
export const findingIndexCost = (tagCount: number, rowCount: number): number =>
  Math.max(tagCount, MAX_TAGS_PER_OBJECT) + rowCount + FINDING_WRITE_OVERHEAD

/**
 * Whether indexing an object leaves it deletable and retirable afterwards.
 *
 * The question the migration turns on, and the one the first version of it did
 * not ask. The old rules allowed a note carrying twenty anchors and four
 * durable types, which is eighty index rows; indexing it makes its own delete
 * cost a hundred and ten actions — one more again when its body is in the
 * bucket — and its retirement a hundred and eleven, against a hard limit of a
 * hundred. Both then fail with a `ValidationException`
 * that says nothing about tags, and the ordinary way out — editing it down to
 * five anchors — is a write of the same size and fails too. The rows can only
 * be removed by a write that cannot be made.
 *
 * So the answer is not to index it. A note this asks about and refuses stays
 * exactly as it was: no rows, deletable, editable, and retirable by the search
 * that `record_finding` falls back on while the flag this holds down stays
 * down. Trim it and the next run indexes it.
 */
export const findingIndexFits = (tagCount: number, rowCount: number): boolean =>
  findingIndexCost(tagCount, rowCount) <= MAX_TRANSACT_ACTIONS

/**
 * Why a transaction was refused, in words a caller can act on.
 *
 * DynamoDB's own answer is `Member must have length less than or equal to 100`,
 * which names neither the object nor the thing to change about it. This names
 * both. Kept here, away from the write it guards, because a message is a thing
 * to read rather than a thing to reach a database for.
 *
 * Nothing should ever see it. `findingIndexFits` is what keeps both sides of
 * every one of those transactions inside the limit, and its arithmetic is the
 * same arithmetic — the boundary is exercised as arithmetic instead, which is
 * the level the claim actually lives at. This is what turns a future miscount
 * into a sentence rather than into a raw `ValidationException`, and it is worth
 * having for that alone.
 */
export const transactionBudgetRefusal = (about: {
  actions: number
  doing: string
  tags: number
  rows: number
}): string | null => {
  if (about.actions <= MAX_TRANSACT_ACTIONS) return null
  return (
    `this object is filed under too much to ${about.doing} in one transaction:` +
    ` ${about.tags} tags and ${about.rows} finding index rows need ${about.actions} actions,` +
    ` and one transaction takes at most ${MAX_TRANSACT_ACTIONS}.` +
    ' Give it fewer anchors or fewer tags first.'
  )
}

/** Whether two key sets name the same rows, so a diff can be taken by string. */
export const findingKeyId = (key: FindingKey): string =>
  `${key.type}\u0000${key.anchor}\u0000${key.subject}`

/**
 * Who is holding a task, if anyone.
 *
 * Addressing is how that is said — `user:{memberId}` — rather than a state on
 * the facet. A task addressed to nobody is unclaimed; addressed to two people
 * it is shared, which is a thing that happens and which a single field could
 * not have expressed.
 */
export const holdersOf = (tags: readonly string[]): string[] =>
  tags.filter((tag) => tag.startsWith('user:')).map((tag) => tag.slice('user:'.length))

/**
 * What a reader may do with a task it can see, in one word.
 *
 * `find_context` returns tasks a caller has no business claiming — captured but
 * undecided, written by a person for themselves, held by somebody else — and
 * returning them with a status alone would leave every reader to re-derive the
 * same rule from tags it should not have to know about. Only `available` is an
 * invitation.
 *
 * The order is the rule. A task in the inbox is undecided whatever else is true
 * of it, and one nobody offered to agents is not theirs to take even when
 * nobody holds it. Holding is read after that, and `user:` can name several
 * people, so a caller among them holds it.
 */
export type TaskAvailability =
  | 'needsClarification'
  | 'notOffered'
  | 'notNow'
  | 'heldBySelf'
  | 'heldByOther'
  | 'available'

export const taskAvailability = (args: {
  status: string
  tags: readonly string[]
  memberId: string
}): TaskAvailability => {
  if (args.status === 'inbox') return 'needsClarification'
  if (!args.tags.includes('context:agent')) return 'notOffered'
  if (args.status !== 'next') return 'notNow'
  const holders = holdersOf(args.tags)
  if (holders.includes(args.memberId)) return 'heldBySelf'
  if (holders.length > 0) return 'heldByOther'
  return 'available'
}

/**
 * Whether an agent should pick this up, and what to say when it should not.
 *
 * Explicitly for agents, actionable now, and not already held by someone else.
 * Silence is not consent: a task that says nothing about who does it is a task
 * a person wrote for themselves.
 *
 * The status is read here, and used to be ignored. Without it an agent could
 * take a task straight out of `inbox` — skipping the one step where somebody
 * says what the line actually is and what would finish it — and out of
 * `scheduled` and `someday`, which are the two states whose whole content is
 * "not now".
 *
 * Answered from `taskAvailability` rather than by testing the same tags again,
 * so that what a reader was told about a task and what `claim_task` does with
 * it cannot come apart.
 */
export const claimableByAgent = (args: {
  status: string
  tags: readonly string[]
  memberId: string
}): { ok: true } | { ok: false; reason: string } => {
  switch (taskAvailability(args)) {
    case 'available':
    case 'heldBySelf':
      return { ok: true }
    case 'needsClarification':
      return {
        ok: false,
        reason:
          'this task is still in inbox: nobody has said what it is or what would finish it — ' +
          'clarify_task it first',
      }
    case 'notOffered':
      return { ok: false, reason: 'this task is not marked for agents (context:agent)' }
    case 'heldByOther':
      return { ok: false, reason: `this task is held by ${holdersOf(args.tags).join(', ')}` }
    case 'notNow':
      return {
        ok: false,
        reason: `this task is ${args.status}, not next: only what is actionable now is there to be taken`,
      }
  }
}

/**
 * The states clarifying a task may put it in.
 *
 * Not `waiting`: handing a task to whoever can answer is `block_task`, which
 * also says who and asks them the question. Two tools answering one request is
 * one of them being wrong about what happened. Not `done` either — finishing
 * takes the evidence of what came of it, which this does not carry.
 */
export const CLARIFIABLE_STATUSES = ['next', 'scheduled', 'someday'] as const

/** Why a status this does not handle is somebody else's call, said in that status's own terms. */
const CLARIFY_REFUSALS: Record<string, string> = {
  inbox: 'inbox is where a task starts; clarifying is how it leaves',
  waiting:
    'waiting is block_task, which also names who can answer and asks them the question',
  done: 'done is complete_task, which takes the evidence of what came of it',
}

export const validateClarification = (args: {
  status: string
  dueAt?: string | null
}): { ok: true } | { ok: false; reason: string } => {
  if (!(CLARIFIABLE_STATUSES as readonly string[]).includes(args.status)) {
    return {
      ok: false,
      reason:
        CLARIFY_REFUSALS[args.status] ??
        `status must be one of: ${CLARIFIABLE_STATUSES.join(', ')}`,
    }
  }
  // A date is the whole of what `scheduled` says. Without one the task is in a
  // state that means "not until", with nothing to say until when — and it drops
  // out of everything `next` is read by, so nobody sees it again.
  if (args.status === 'scheduled' && !args.dueAt?.trim()) {
    return { ok: false, reason: 'scheduled needs dueAt: the date is the whole of what it says' }
  }
  // An omitted date leaves the one that is there, which is why the emptiness is
  // asked about first and only a value somebody actually sent is judged.
  const day = args.dueAt?.trim()
  if (day) return validateDueAt(day)
  return { ok: true }
}

/**
 * Whether this member may clarify a task, given who is holding it.
 *
 * Refused while another member holds it, and refused for the status as much as
 * for the criteria — which was not obvious, and is the safe half of the two
 * readings. Moving a held `next` to `scheduled` leaves the holder's `user:` tag
 * exactly where it was while the task drops out of what that holder is shown as
 * owing: taken from them without ever being released. Rewriting the criteria of
 * work already under way changes, behind the holder's back, what they agreed to
 * finish.
 *
 * This is the default until the authorization table decides who may act on what
 * somebody else holds; it is deliberately stricter than that table is likely to
 * be, because the wrong answer here is silent.
 */
export const clarifiableBy = (
  tags: readonly string[],
  memberId: string,
): { ok: true } | { ok: false; reason: string } => {
  const others = holdersOf(tags).filter((holder) => holder !== memberId)
  if (others.length === 0) return { ok: true }
  return {
    ok: false,
    reason:
      `this task is held by ${others.join(', ')}: what it is and what would finish it were ` +
      'agreed when they took it, and neither is yours to change while they hold it',
  }
}

/**
 * The tags a task carries after it is clarified.
 *
 * `forAgent` omitted leaves `context:agent` as it was: clarifying a task to
 * move its date should not quietly withdraw an offer, and should not make one.
 *
 * `someday` drops the caller's own address and nobody else's. "Not now" and
 * "owed by me" cannot both be true, so a member putting a task away releases
 * it — but releasing somebody else's hold is taking their work off them, which
 * is why `clarifiableBy` refuses that case before this is reached.
 */
export const clarifiedTags = (args: {
  tags: readonly string[]
  status: string
  forAgent?: boolean | null
  memberId: string
}): string[] => {
  const kept = args.tags.filter(
    (tag) => !(args.status === 'someday' && tag === `user:${args.memberId}`),
  )
  if (args.forAgent === false) return kept.filter((tag) => tag !== 'context:agent')
  if (args.forAgent === true && !kept.includes('context:agent')) return [...kept, 'context:agent']
  return kept
}

/**
 * Where what would finish a task lives in its body, and how it is marked.
 *
 * At the top, between markers, because clarifying happens more than once: a
 * task moved to `next` and later put off to `scheduled` is clarified again.
 * Appending would leave two answers to one question with nothing saying which
 * is current, and replacing the body would throw away everything written into
 * the task since.
 */
export const CRITERIA_OPEN = '<!-- criteria -->'
export const CRITERIA_CLOSE = '<!-- /criteria -->'

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

/**
 * What criteria a body carries, and what else is in it.
 *
 * `criteria: null` is a body with no markers at all, which is every task until
 * somebody clarifies it. Anything other than exactly one complete pair at the
 * very start is unreadable rather than repairable: one marker alone, two pairs,
 * or a pair below prose is either a body somebody hand-edited or a rewrite that
 * half-landed, and picking which pair is "the" criteria would move or delete
 * text nobody asked to touch.
 *
 * Read here, in one place, because two callers ask the same question of a body
 * from opposite ends — one about to write criteria into it, one about to let
 * somebody else write over it — and a second copy of this parse is a second
 * answer waiting to disagree with the first.
 */
export type CriteriaBlock =
  | { ok: true; criteria: string | null; rest: string }
  | { ok: false; reason: string }

export const criteriaIn = (body: string): CriteriaBlock => {
  const opens = occurrences(body, CRITERIA_OPEN)
  const closes = occurrences(body, CRITERIA_CLOSE)
  if (opens === 0 && closes === 0) return { ok: true, criteria: null, rest: body }

  const open = body.indexOf(CRITERIA_OPEN)
  const close = body.indexOf(CRITERIA_CLOSE)
  if (opens !== 1 || closes !== 1 || close < open || body.slice(0, open).trim() !== '') {
    return {
      ok: false,
      reason: 'this body does not carry exactly one criteria block at the top of it',
    }
  }

  return {
    ok: true,
    criteria: body.slice(open + CRITERIA_OPEN.length, close).trim(),
    // Everything after the closing marker, separators included: what a rewrite
    // replaces is the criteria, not the task.
    rest: body.slice(close + CRITERIA_CLOSE.length),
  }
}

/**
 * A body carrying these criteria at the top of it, or a refusal that changes
 * nothing.
 *
 * Exactly one complete pair, at the very start, is what this manages. Any other
 * arrangement of markers is refused rather than repaired — see `criteriaIn` for
 * why. A refusal costs a call; a wrong guess costs the body, and the body is
 * the only place the task says anything.
 */
export const bodyWithCriteria = (
  body: string,
  criteria: string,
): { ok: true; content: string } | { ok: false; reason: string } => {
  const text = criteria.trim()
  if (text === '') {
    return { ok: false, reason: 'criteria is required: say what would make this task finished' }
  }
  // Otherwise the next rewrite reads its own markers back and finds several.
  if (text.includes(CRITERIA_OPEN) || text.includes(CRITERIA_CLOSE)) {
    return {
      ok: false,
      reason: `criteria may not contain ${CRITERIA_OPEN} or ${CRITERIA_CLOSE}: those mark where it goes`,
    }
  }

  const block = `${CRITERIA_OPEN}\n${text}\n${CRITERIA_CLOSE}`
  const found = criteriaIn(body)
  if (!found.ok) {
    return {
      ok: false,
      reason:
        'this task does not carry exactly one criteria block at the top of its body, so ' +
        'rewriting it would move or drop text nobody asked to touch; read it, fix the markers, ' +
        'and clarify it again',
    }
  }
  if (found.criteria === null) {
    return { ok: true, content: body.trim() === '' ? block : `${block}\n\n${body}` }
  }

  return { ok: true, content: `${block}${found.rest}` }
}

/**
 * Whether an edit to a task's body leaves what would finish it where it was.
 *
 * `clarify_task` is the one route that writes criteria. It is not the one route
 * that writes a body: the generic GraphQL update stays open to the web screen
 * and to every other caller, so a raw `updateObject(content)`, an old client or
 * a concurrent edit can send whatever text it likes over the top of a block
 * somebody agreed to. A rule enforced only by the screen is not an invariant,
 * so it is enforced where the body is written instead, and it says the same
 * thing to all of them: keep the block, at the top, saying what it said.
 *
 * A body whose markers were already unreadable is left alone. There is nothing
 * intact there to defend, and refusing would leave nobody able to repair it —
 * which is exactly what `bodyWithCriteria` tells whoever hits that case to do.
 *
 * Writing a block where there was none is refused all the same. Keeping only
 * the losing direction would leave `clarify_task` the one route that can take
 * criteria away and no route at all that has to be used to put them there:
 * anybody could type the markers into a body and walk out with a task that
 * looks agreed, on which this guard then closes. Deciding what would finish a
 * task and deciding it is ready to be worked on are the same act, and that act
 * is `clarify_task`.
 */
export const contentKeepsCriteria = (
  before: string,
  after: string,
): { ok: true } | { ok: false; reason: string } => {
  const had = criteriaIn(before)
  if (!had.ok) return { ok: true }

  const now = criteriaIn(after)
  if (had.criteria === null) {
    if (!now.ok || now.criteria === null) return { ok: true }
    return {
      ok: false,
      reason:
        'this edit writes what would finish this task, which clarify_task decides: it settles the ' +
        'criteria and the status together, so a body cannot arrive carrying criteria on its own',
    }
  }

  if (!now.ok) {
    return {
      ok: false,
      reason:
        `${now.reason}, and it carried one before this edit: leave ${CRITERIA_OPEN} and ` +
        `${CRITERIA_CLOSE} as the first thing in the body, with the criteria between them`,
    }
  }
  if (now.criteria === null) {
    return {
      ok: false,
      reason:
        'this edit drops what would finish this task: the criteria block belongs at the top of ' +
        'the body, and clarify_task is what changes what it says',
    }
  }
  if (now.criteria !== had.criteria) {
    return {
      ok: false,
      reason:
        'what would finish this task is not edited along with the rest of the body: it was ' +
        'agreed when the task was clarified, and clarify_task is what changes it',
    }
  }
  return { ok: true }
}

/**
 * What a waiting task is waiting *for*, and where it is kept.
 *
 * `waitingOn` was never this. It takes a free string and turns it into a
 * `user:` tag with no check that anybody of that name exists — which makes it
 * an **address**, the member who can answer — and `user:` is read by
 * `holdersOf`, by what `orient` says is addressed to you, by `taskAvailability`
 * and by `clarifiableBy`. Putting "when the video is published" there does not
 * record a condition; it invents a member and gives them the task. So the
 * condition needs somewhere of its own, and it must be somewhere no index reads
 * as a person.
 *
 * It is kept in the body, between markers, for the reason the criteria are: the
 * body is where a transition already records what happened, so the condition
 * travels with the task through `export`, `import` and every revision of its
 * history without a schema change, a migration or a second place to keep it in
 * step. **The price is that reading it back is a parse, and the price is paid
 * once, here** — one pair of markers, read by one function, refusing an
 * arrangement it cannot read rather than guessing at it. A sentence appended to
 * the prose would have cost the same write and been readable only by a human.
 *
 * What the body cannot buy is a query: nothing can ask "what is waiting on the
 * release". That is not what the condition is for — a waiting task is brought
 * back into view by how long it has gone untouched, not by what it names — and
 * an index over free text is not a thing to add before anybody has asked a
 * question it would answer.
 *
 * At the end rather than the top, which is where the criteria block lives. Two
 * blocks competing for "the first thing in the body" would make
 * `bodyWithCriteria`'s rule — exactly one pair, at the very start — false for
 * every task that had ever been blocked.
 */
export const UNTIL_OPEN = '<!-- until -->'
export const UNTIL_CLOSE = '<!-- /until -->'

export type UntilBlock =
  | { ok: true; until: string | null; rest: string }
  | { ok: false; reason: string }

/**
 * What a body says it is waiting for, and what is left of it without that.
 *
 * `until: null` is a body with no markers, which is every task nobody has
 * blocked with a condition. Anything other than exactly one complete pair is
 * unreadable rather than repairable, on `criteriaIn`'s reasoning: one marker
 * alone or two pairs is a hand-edited body or a half-landed rewrite, and
 * picking which pair is "the" condition would move or delete text nobody asked
 * to touch.
 *
 * Unlike the criteria this does not care *where* in the body the pair is. It
 * does not have to: the block is replaced whole, and nothing else in the system
 * claims a position in a task's body except the criteria, which claim the
 * start.
 */
export const untilIn = (body: string): UntilBlock => {
  const opens = occurrences(body, UNTIL_OPEN)
  const closes = occurrences(body, UNTIL_CLOSE)
  if (opens === 0 && closes === 0) return { ok: true, until: null, rest: body }

  const open = body.indexOf(UNTIL_OPEN)
  const close = body.indexOf(UNTIL_CLOSE)
  if (opens !== 1 || closes !== 1 || close < open) {
    return { ok: false, reason: 'this body does not carry exactly one until block' }
  }

  return {
    ok: true,
    until: body.slice(open + UNTIL_OPEN.length, close).trim(),
    rest: `${body.slice(0, open)}${body.slice(close + UNTIL_CLOSE.length)}`,
  }
}

/**
 * A body carrying this condition, or a refusal that changes nothing.
 *
 * Replaced rather than appended, because blocking happens more than once: a
 * task that waited for one thing and now waits for another would otherwise
 * carry both with nothing saying which is current — the fault
 * `bodyWithCriteria` was written to avoid, in the same shape.
 */
export const bodyWithUntil = (
  body: string,
  until: string,
): { ok: true; content: string } | { ok: false; reason: string } => {
  const text = until.trim()
  if (text === '') {
    return { ok: false, reason: 'until is blank: say what has to happen before this can go on' }
  }
  // Otherwise the next rewrite reads its own markers back and finds several.
  if (text.includes(UNTIL_OPEN) || text.includes(UNTIL_CLOSE)) {
    return {
      ok: false,
      reason: `until may not contain ${UNTIL_OPEN} or ${UNTIL_CLOSE}: those mark where it goes`,
    }
  }

  const found = untilIn(body)
  if (!found.ok) {
    return {
      ok: false,
      reason:
        'this task does not carry exactly one until block, so rewriting it would move or drop ' +
        'text nobody asked to touch; read it, fix the markers, and block it again',
    }
  }

  const block = `${UNTIL_OPEN}\n${text}\n${UNTIL_CLOSE}`
  const rest = found.rest.trim()
  return { ok: true, content: rest === '' ? block : `${rest}\n\n${block}` }
}

/**
 * How many whole days ago something was last written to.
 *
 * Named for what it measures and not for what a reader would like it to mean.
 * `Object.updatedAt` is the last write of any kind, so for a task blocked a
 * moment ago it *is* when the waiting started, and it moves again the next time
 * anybody edits the body. Nothing anywhere records when a task entered its
 * current status — a transition rewrites the facet with `seq` 0 and the index
 * sort key carries `createdAt` — so "waiting for N days" is a number this
 * system cannot answer, and printing this one under that heading would be a
 * measurement of one thing wearing the name of another.
 *
 * Whole days, floored, because that is the resolution the question has: an
 * agent deciding whether to go and ask again is not helped by hours.
 */
export const untouchedForDays = (updatedAt: string, now: Date = new Date()): number => {
  const then = Date.parse(updatedAt)
  if (Number.isNaN(then)) return 0
  return Math.max(0, Math.floor((now.getTime() - then) / (24 * 60 * 60 * 1000)))
}

/**
 * The one rule: a task somebody else may take has to say what would finish it.
 *
 * A task whose completion only its author can judge is a task only its author
 * can do — #6 — so the moment a task is somebody else's to take, what would
 * finish it has to be written down. `claim_task` takes what is `next`,
 * `context:agent` and unheld, and that is the whole of the takeable set: this
 * is exactly it, and no wider.
 *
 * No wider on purpose. `waiting`, `scheduled`, `someday` and `done` carrying
 * the tag are nobody's to take either, so holding them to the rule bought
 * nothing and cost something real — `complete_task` and `block_task` would have
 * refused to close or park a task written before any of this, which is stopping
 * the person tidying up rather than the person taking work nobody defined. The
 * only route out of those states and into `next` is `clarify_task`, and that
 * writes the criteria itself.
 *
 * `inbox` passes with the tag on it for the same reason it always did: a
 * captured line is not an offer.
 *
 * Read as a property of the resulting state rather than of the call, which is
 * what lets every write path ask the same question. It was a habit of one door
 * before that: `createObject` refused an offered task, and then `updateObject`
 * moved a captured one to `next`, `retag` renamed a tag into `context:agent`,
 * and the whole rule was gone. A rule kept in one place is not an invariant.
 *
 * The write paths, counted rather than guessed at — the question being "how
 * many paths can leave a task `next`", not "is there anywhere else":
 *
 * - `createObject` writes the status and the tags. Checked, and it can never
 *   pass with the tag on: a body arriving with a criteria block is refused a
 *   few lines earlier, so no creation call can carry what this asks for.
 * - `updateObject` writes both. Checked; this is the door the rule was walked
 *   past, by moving a captured `inbox` task to `next`.
 * - `retag` writes tags and no status. Checked: it can rename any tag into
 *   `context:agent` across a whole project, offering tasks nobody clarified.
 * - `transitionTask` writes both, on four transitions, of which two reach
 *   `next` — `claim_task` and `clarify_task`. Checked once, on the state the
 *   transition leaves, so `block_task` (to `waiting`) and `complete_task` (to
 *   `done`) pass through it without it ever firing, and `clarify_task`
 *   satisfies it with the criteria it just wrote.
 * - `capture` writes both, and now reaches `next`. Its `items` still land in
 *   `inbox` carrying no `context:agent`, so that half cannot reach the rule
 *   from either side; a `decided` entry can, and satisfies it the way
 *   `clarify_task` does — with the criteria it was given, written into the
 *   body by the same `bodyWithCriteria` before the transaction is built. An
 *   entry whose criteria are blank or carry the markers is refused there, so
 *   nothing reaches this with an offer and an empty block.
 * - `deleteObject` leaves no tags at all.
 * - `renameNode` rewrites only the machine tag: neither status nor offer.
 * - `moveNode` and `deleteNode` read a facet a task does not have;
 *   `describeFile` refuses any kind but `file`; `putFile` and `createNode`
 *   fix the kind to file or directory; `saveGuide`, `appendToLog` and
 *   `recordFinding` write notes at ids no task can occupy; the artifact
 *   handlers refuse anything but a file. None of them touches a task.
 */
export const offerNeedsCriteria = (
  args: { status: string; tags: readonly string[]; body: string },
  /**
   * What this route can do about it, in that route's own words.
   *
   * A refusal naming a way out the caller does not have is worse than none: it
   * reads as an instruction and cannot be followed. The routes differ in what
   * they can change, so each supplies its own — see `OFFER_EXITS`.
   */
  exit: string,
): { ok: true } | { ok: false; reason: string } => {
  if (args.status !== 'next' || !args.tags.includes('context:agent')) return { ok: true }
  // A block nobody can read is not a statement of anything, so an unreadable
  // body counts as carrying no criteria rather than as carrying some.
  const found = criteriaIn(args.body)
  if (found.ok && found.criteria) return { ok: true }

  return {
    ok: false,
    reason:
      'this would leave the task next and offered to agents with nothing saying what would ' +
      'finish it, and a task only its author can judge finished is one only its author can ' +
      `do. ${exit}`,
  }
}

/**
 * The way out of the rule that each write path actually has.
 *
 * Together in one place so that the wording of a refusal is read beside the
 * others, and so that adding a route means adding an entry here rather than
 * inventing a sentence at the call site.
 */
export const OFFER_EXITS: Record<
  'creating' | 'editing' | 'renaming' | 'transitioning' | 'capturing',
  string
> = {
  // The tags are the caller's to choose here, and the criteria are not: a body
  // arriving with the block already in it is refused a few lines earlier, so
  // there is no argument this call could have carried them in.
  creating:
    'What would finish it is written by clarify_task and by no other route, so there is nothing ' +
    'this call could carry to satisfy that. Create it in inbox and clarify_task it out, or leave ' +
    'context:agent off — then it is yours to do, and yours to judge finished.',
  // One call carries the tags and the status together, so either of them can be
  // the thing that changes.
  editing:
    'clarify_task moves a task to next and writes what would finish it in the same call; this ' +
    'one can leave the status where it is instead, or send context:agent away with the change.',
  // One tag across whatever carries it. The objects are not this caller's
  // subject, so the way out is to leave this one out of the rewrite.
  renaming: 'clarify_task it first, or name what to rewrite with objectIds and leave this one out.',
  // Neither the tags nor the body are arguments to a transition, so the way out
  // is a call before this one.
  transitioning:
    'clarify_task says what would finish it without disturbing anything else, and takes one call.',
  // The one route where both are arguments of the same call, so the way out is
  // to change what this call said rather than to make another one.
  capturing:
    'Every decided entry carries its own criteria: say what would finish this one, or leave ' +
    'forAgent off and keep it yours to judge. A line you cannot say that about belongs in ' +
    'items, where it lands in inbox and waits for somebody to decide.',
}

/**
 * Which kinds a `find_context` call is asking about.
 *
 * Both omitted is the case worth designing for: an agent that says nothing
 * should get findings and tasks together, because asking it to opt in to tasks
 * is asking it to know they exist, and that is exactly why they went unused.
 * `mixedByDefault` is what says whether that has been reached — see
 * `NOTES_ONLY_BELOW_HOOK_VERSION` for what is being waited on and how it ends.
 * The argument is passed in rather than read here so that both sides of it stay
 * testable without moving a constant.
 *
 * `types` named without `kinds` is the compatibility case, and is not affected
 * by any of that. Those callers were asking for findings of certain types, and
 * this API is public enough to have callers nobody here knows about; a task has
 * no `type:` tag, so answering one with tasks would be answering a question it
 * did not ask. What is preserved is the *kind* — the order and the paging
 * deliberately changed.
 *
 * Neither default reaches files. `CONTEXT_DEFAULT_KINDS` says which kinds a
 * caller that named nothing gets, and it is not every kind this can answer
 * about: a file is answered to a caller that asked for one.
 */
export const contextKinds = (
  kinds: readonly string[] | null | undefined,
  types: readonly string[] | null | undefined,
  mixedByDefault: boolean,
): ContextKind[] => {
  if (kinds?.length) {
    const unknown = kinds.filter((kind) => !(CONTEXT_KINDS as readonly string[]).includes(kind))
    if (unknown.length > 0) {
      throw new Error(`kinds must be drawn from ${CONTEXT_KINDS.join(', ')}: ${unknown.join(', ')}`)
    }
    return CONTEXT_KINDS.filter((kind) => kinds.includes(kind))
  }
  if (types?.length) return ['note']
  return mixedByDefault ? [...CONTEXT_DEFAULT_KINDS] : ['note']
}

/**
 * Which types a `find_context` call is narrowing to, and empty for none.
 *
 * **Naming none is not a default to be substituted.** It used to be: the
 * resolver put the four durable types in place of an absent argument, and a
 * note carrying no `type:` tag at all was then structurally unreachable — no
 * caller could ask for it, because the way to ask was to name a type it did not
 * have. So an answer of nothing meant either "nothing is recorded here" or
 * "something is, untagged", and no call could tell those apart. Everything that
 * tells an agent to call this first rests on the first reading being the only
 * one, so the absence has to mean *every* type, and that is an empty filter
 * rather than a wide one.
 *
 * What a named type is checked against is the whole vocabulary, not the durable
 * part of it, and unknown values are refused rather than ignored, for the same
 * reason `contextKinds` refuses an unknown kind: a filter nothing can match
 * answers with an empty page, which reads exactly like an empty workspace.
 */
export const contextTypes = (types: readonly string[] | null | undefined): string[] => {
  if (!types?.length) return []
  const unknown = types.filter((type) => !(CONTEXT_TYPES as readonly string[]).includes(type))
  if (unknown.length > 0) {
    throw new Error(`types must be drawn from ${CONTEXT_TYPES.join(', ')}: ${unknown.join(', ')}`)
  }
  return CONTEXT_TYPES.filter((type) => types.includes(type))
}

/**
 * Whether a hydrated row belongs in a `find_context` answer.
 *
 * `types` applies to notes and to nothing else. Neither a task nor a file
 * carries a `type:` tag, so the filter that selects findings excludes every one
 * of them by construction — which is why they are separate branches rather than
 * one conjunction with `kinds` bolted on.
 *
 * An empty `types` filters on nothing, and the note branch is where that has to
 * be said: a caller that named no type is asking about the anchor, and a note
 * filed under it with no `type:` tag is as much of an answer to that as one
 * carrying `type:plan`. `contextTypes` is what decides that an empty list
 * arrives here rather than a substituted default.
 */
export const matchesContext = (
  row: { kind: string; tags: readonly string[] },
  kinds: readonly ContextKind[],
  types: readonly string[],
): boolean =>
  (kinds.includes('task') && row.kind === 'task') ||
  (kinds.includes('file') && row.kind === 'file') ||
  (kinds.includes('note') &&
    row.kind === 'note' &&
    (types.length === 0 || types.some((type) => row.tags.includes(`type:${type}`))))

/**
 * What a title search is really looking for, from what somebody typed.
 *
 * `byKindTitle` is written with `normalizeName`, so a prefix has to arrive in
 * that form or it matches nothing: `ＤＥＳＩＧＮ` and `Design` are one title in
 * the index and two strings here. The same function rather than its rules
 * restated, because a second implementation of NFKC-and-case-fold is a pair of
 * strings that agree until one of them is edited.
 *
 * It trims, and that has a consequence worth knowing rather than discovering: a
 * trailing space cannot narrow a search. `design ` and `design` ask the same
 * question, because the index holds no title with a space on either end for the
 * first to match.
 *
 * **Nothing that normalises to nothing is accepted.** An empty sort-key
 * condition is not a narrow query, it is the whole partition — every note and
 * every task in the workspace, read a page at a time until the budget stops it,
 * for a caller who pressed return on an empty box. Refused here rather than
 * guarded at the query, so the one place that decides it is the one place a test
 * can reach without DynamoDB.
 */
export const titleSearchPrefix = (raw: string | null | undefined): string => {
  const prefix = normalizeName(raw ?? '')
  if (prefix === '') {
    throw new Error(
      'a title search needs something to match: a prefix of blank space asks for every note and ' +
        'task there is',
    )
  }
  return prefix
}

/**
 * Which kinds a title search drives on, and what naming none means.
 *
 * Every kind carries the index's keys — a file and a directory have titles too —
 * so naming one is allowed rather than refused. The default is notes and tasks
 * because that is what the search screen and `search_titles` are for: the files
 * have a tree of their own to be found in, and the directories *are* that tree.
 *
 * An unknown kind is refused for the reason `contextKinds` refuses one: it would
 * drive a partition that cannot exist, and an empty partition ends immediately,
 * so the answer would be an empty page that reads exactly like a workspace with
 * nothing in it.
 */
export const titleSearchKinds = (kinds: readonly string[] | null | undefined): ObjectKind[] => {
  if (!kinds?.length) return [...TITLE_SEARCH_DEFAULT_KINDS]
  const unknown = kinds.filter((kind) => !(OBJECT_KINDS as readonly string[]).includes(kind))
  if (unknown.length > 0) {
    throw new Error(`kinds must be drawn from ${OBJECT_KINDS.join(', ')}: ${unknown.join(', ')}`)
  }
  return OBJECT_KINDS.filter((kind) => kinds.includes(kind))
}

/**
 * Separates a title from the id that makes it unique in the merge.
 *
 * Lower than every character a normalised title can hold in practice, which is
 * what keeps the merged order the same order the index is in. A space would not
 * be: `a` and `a b` are two titles the index sorts in that order, and joining
 * with `#` would compare `a#…` against `a b…` and put the longer one first.
 * The merge would still lose nothing — each stream is consumed in its own order
 * whatever this says — but the page would come back in an order nobody chose.
 *
 * It is never stored. The index's sort key is the title; this string exists for
 * the length of one request.
 */
const TITLE_KEY_SEPARATOR = '\u0000'

/**
 * The key one row of `byKindTitle` is merged on.
 *
 * The index's sort key is the normalised title and nothing else, so two objects
 * that share a title share a key — and `anchorMerge` reads two heads with one
 * key as one object under two anchors, consumes both and returns one. Two notes
 * called `meeting` are not that, and the one in the second stream would
 * disappear from the answer entirely. The object id is what tells them apart,
 * and it is unique by construction.
 */
export const titleMergeKey = (normalizedTitle: string, objectId: string): string =>
  `${normalizedTitle}${TITLE_KEY_SEPARATOR}${objectId}`

/**
 * How many of each a page of a `find_context` answer may carry, and which of
 * them ends it.
 *
 * One stream is read at one position, so three things cannot hold at once:
 * that files never push a finding out, that no file is lost, and that there is
 * a single cursor. Holding a file back for the next page needs a position of
 * its own, and the next call then re-reads the stretch the findings have
 * already passed — on a tag dense with files that spends the page budget
 * without the findings moving at all. So a file over the budget is dropped
 * rather than carried, and the page ends where the notes and tasks say it does.
 *
 * A caller that asked for files alone is the one route with nothing to share
 * with: files take the whole limit, and files decide the end of the page.
 *
 * **The file budget sits beside `limit` rather than inside it**, so a mixed
 * page may come to `limit` notes and tasks plus five files. Inside it, the
 * files would be spending the number the caller asked for the findings with,
 * which is the push-out this exists to prevent. `Math.min` matters only to a
 * caller asking for fewer than five: without it `limit: 1` would answer with
 * six rows.
 */
export type ContextQuota = {
  /** How many notes and tasks this page may carry. */
  notesAndTasks: number
  /** How many files, beyond which the rest of them on this page are dropped. */
  files: number
  /** Which pool, once full, ends the page. */
  endsOn: 'notesAndTasks' | 'files'
}

export const contextQuota = (kinds: readonly ContextKind[], limit: number): ContextQuota => {
  const records = kinds.includes('note') || kinds.includes('task')
  if (!records) return { notesAndTasks: 0, files: limit, endsOn: 'files' }
  return {
    notesAndTasks: limit,
    files: kinds.includes('file') ? Math.min(limit, MIXED_ANSWER_FILE_LIMIT) : 0,
    endsOn: 'notesAndTasks',
  }
}

/**
 * The tags a task carries after it changes hands.
 *
 * Holding is said by addressing, so a transition that changes who holds a task
 * must *replace* the address rather than add to it — otherwise finishing a
 * task leaves it in its old holder's queries forever, and handing one on leaves
 * two people believing it is theirs. `undefined` releases it.
 *
 * A transition that says nothing about holding (`rewrite` false) leaves every
 * existing address alone: only the state moved.
 */
export const addressedTo = (
  tags: readonly string[],
  holder: string | undefined,
  rewrite: boolean,
): string[] => {
  const kept = tags.filter((tag) => !(rewrite && tag.startsWith('user:')))
  return holder && !kept.includes(`user:${holder}`) ? [...kept, `user:${holder}`] : kept
}

/**
 * The tags a task carries once it is finished: released, and signed.
 *
 * Two facts that one namespace was being asked to state at once. `user:` is
 * what a member is shown as owing, so a finished task has to leave it or sit in
 * that list forever; but dropping it was also dropping the only record that
 * this member is the one who did the work. `finishedBy:` is that record, and it
 * is a separate namespace precisely so that it answers "what have I finished"
 * without answering "what do I owe" — the owed list and the offer to agents
 * both drive on `user:` and neither can see this.
 *
 * Written wherever a task reaches `done`, which is two paths: `complete_task`,
 * and the generic update the task screen saves through. One of them releasing
 * and the other not is how the holders piled up on finished tasks in the first
 * place, so both call this rather than each doing half of it.
 */
export const finishedTags = (tags: readonly string[], memberId: string): string[] => {
  const released = addressedTo(tags, undefined, true)
  const signature = finishedByTag(memberId)
  return released.includes(signature) ? released : [...released, signature]
}

/**
 * Whether an edit may move a task from the status it has to the one it names.
 *
 * `complete_task`, `block_task` and `clarify_task` each refuse to move a task
 * out of `done`, for a reason that is about the task rather than about the
 * tool: a finished task has already recorded what came of it, and reopening it
 * from an edit leaves that record standing against work that is under way
 * again. The generic update reaches the same facet by another door, so until
 * this existed the rule held only for callers who happened to use a task tool.
 *
 * Finishing through the generic update is allowed, and so is editing a finished
 * task's title or body: what is refused is the transition out.
 */
export const taskStatusEditable = (
  from: string | undefined,
  to: string,
): { ok: true } | { ok: false; reason: string } =>
  from === 'done' && to !== 'done'
    ? {
        ok: false,
        reason: `this task is already ${from}, and what came of it is already recorded`,
      }
    : { ok: true }

/**
 * The trimming-and-length rule a captured line obeys, wherever it arrived from.
 *
 * One statement of it, because `capture` now takes lines in two shapes and a
 * second copy of the rule is a second answer waiting to disagree: a title the
 * undecided half refuses and the decided half accepts is a title that reaches
 * storage through whichever door the caller happened to use.
 */
const capturedTitle = (line: string, maxTitleLength: number): string => {
  const trimmed = line.trim()
  // Counted in code points: UTF-16 units would count an emoji as two, and
  // bytes would make the limit depend on the language.
  if ([...trimmed].length > maxTitleLength) {
    throw new Error(
      `a captured line may be at most ${maxTitleLength} characters; one is ${[...trimmed].length}`,
    )
  }
  return trimmed
}

/**
 * The lines a `capture` request actually becomes.
 *
 * Capture has to be cheap or it does not happen, so this forgives what a person
 * or an agent will really send: trailing blank lines, a list pasted as one
 * string, the same list pasted twice. What it does not forgive is a request
 * that would leave nothing behind, or a line long enough that it was plainly
 * not meant as a title — those are reported, because unlike a blank line they
 * leave the caller believing something was written when it was not.
 *
 * A line is a task, so an item containing newlines becomes several. That means
 * the result is not one-to-one with the input, which is why the caller is told
 * what was written rather than handed a bare list of ids.
 */
export const captureLines = (
  items: readonly string[],
  limits: {
    maxItems: number
    maxTitleLength: number
    maxItemsBecause?: string
    /**
     * The lines the other half of this batch already claimed — what `decided`
     * became, when a call carried both.
     *
     * Two things rest on it. A line sent as an item *and* as a decided one is
     * dropped here rather than written twice, because two tasks for one line is
     * the failure that a caller cannot see and cannot undo in one call; the
     * decided one wins, since somebody said what would finish it and that is
     * strictly more than the same line captured raw. And the count below is a
     * count of the whole batch, because both halves are spent out of the one
     * transaction.
     */
    beside?: readonly string[]
  },
): string[] => {
  const lines: string[] = []
  const beside = limits.beside ?? []
  const seen = new Set<string>(beside)

  for (const item of items) {
    for (const line of item.split('\n')) {
      const trimmed = capturedTitle(line, limits.maxTitleLength)
      // A blank line is not a mistake worth refusing a whole batch over.
      if (trimmed === '') continue
      // First occurrence wins. Pasting the same list twice is likelier than
      // wanting two identical entries in an inbox.
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      lines.push(trimmed)
    }
  }

  const total = lines.length + beside.length
  if (total === 0) throw new Error('there is nothing to capture')
  if (total > limits.maxItems) {
    // The limit moves with the tags the batch carries, so it says what it is
    // and why: a caller told "at most 14" by a tool documented as taking 20 has
    // no way to see that dropping an anchor is the other way out.
    const because = limits.maxItemsBecause ? ` ${limits.maxItemsBecause}` : ''
    throw new Error(
      `at most ${limits.maxItems} lines can be captured at once${because}; this is ${total}`,
    )
  }
  return lines
}


/** A line `capture` is about to write, and everything that decides how. */
export type CapturedLine = {
  title: string
  /** Its body: the criteria block for a decided line, empty for a captured one. */
  body: string
  status: 'inbox' | 'next'
  /** Whether `context:agent` goes on it. */
  offered: boolean
}

/** One entry of `capture`'s `decided` argument, as it arrives. */
export type DecidedCapture = {
  line?: string | null
  criteria?: string | null
  forAgent?: boolean | null
}

/**
 * The lines a caller already knows what to do with.
 *
 * `capture` was built to decide nothing, and that is still what `items` does.
 * What it could not do was *finish* deciding: a line whose completion condition
 * the caller could state in the same breath still had to land in `inbox` and
 * wait for a second call, and the second call is the one that was never made —
 * every task in the workspace sat at `needsClarification`. So a caller that can
 * say what would finish a line says it here, and the line lands in `next`.
 *
 * It goes through `bodyWithCriteria`, the function `clarify_task` writes
 * criteria with, so there is one answer to where the block goes and what may be
 * in it. The body it is given is empty — this is the object's first revision —
 * which is why the only two refusals that can come back are blank criteria and
 * criteria carrying the markers themselves.
 *
 * One entry is one task. An `items` string containing newlines becomes several
 * lines, and that forgiveness cannot be extended here: one criteria cannot
 * describe two tasks, so the only honest readings of an embedded newline are
 * "the same condition finishes both", which is a claim the caller did not make,
 * and a refusal.
 */
export const captureDecided = (
  entries: readonly DecidedCapture[],
  limits: { maxTitleLength: number; maxCriteriaLength: number },
): CapturedLine[] => {
  const lines: CapturedLine[] = []
  const seen = new Set<string>()

  for (const entry of entries) {
    const raw = entry.line ?? ''
    if (raw.includes('\n')) {
      throw new Error(
        'a decided line is one task: it carries one criteria, which cannot say what would ' +
          'finish two. Send them as separate entries.',
      )
    }
    const title = capturedTitle(raw, limits.maxTitleLength)
    // Unlike a blank line in `items`, this one is not forgiven. An entry
    // carrying criteria and no line is a caller that meant to say something,
    // and skipping it would report a batch written with that something missing.
    if (title === '') throw new Error('a decided entry needs a line: what the task is')
    const criteria = (entry.criteria ?? '').trim()
    if ([...criteria].length > limits.maxCriteriaLength) {
      throw new Error(
        `criteria may be at most ${limits.maxCriteriaLength} characters; one is ` +
          `${[...criteria].length}. That much is the task's body — capture it, clarify it, ` +
          'and write the body separately.',
      )
    }
    const written = bodyWithCriteria('', criteria)
    if (!written.ok) throw new Error(written.reason)
    // First occurrence wins, as it does for `items`, and for the same reason.
    if (seen.has(title)) continue
    seen.add(title)
    lines.push({
      title,
      body: written.content,
      status: 'next',
      offered: entry.forAgent === true,
    })
  }

  return lines
}

/**
 * The tasks a write was asked to close on its way out, or why it will not try.
 *
 * Counted on distinct ids, so a caller that named one twice is not refused for
 * a repetition — the same reason `recordFinding` deduplicates its anchors
 * before it counts them. Refused here, before the write, because this is the
 * last moment refusing is honest: once the log entry or the finding has
 * committed, a thrown error is a caller writing it a second time.
 */
export const validateCompletes = (
  objectIds: readonly string[] | null | undefined,
  max: number,
): { ok: true; objectIds: string[] } | { ok: false; reason: string } => {
  const named = Array.from(new Set((objectIds ?? []).map((id) => id.trim()).filter(Boolean)))
  if (named.length > max) {
    return {
      ok: false,
      reason:
        `at most ${max} tasks can be closed by one write; this names ${named.length}. Each is ` +
        'its own transaction after this write has already committed, so the rest are ' +
        'complete_task calls of their own.',
    }
  }
  return { ok: true, objectIds: named }
}

/**
 * The tag a work log is filed under, from whatever the caller called the work.
 *
 * Callers pass what they have: `alayashiki`, `project:alayashiki`, or the repo
 * tag `repo:github.com/owner/name` that `suggest_tags` hands them and that
 * every finding about that repository already carries. Prefixing all three with
 * `project:` produces `project:repo:github.com/owner/name`, which matches
 * nothing anybody will ever search for — the log is written, and then it is
 * lost.
 *
 * So a value that already names a namespace is kept as it is.
 */
export const workLogTag = (project: string): string => {
  const trimmed = project.trim()
  return /^[a-z][a-z0-9-]*:/i.test(trimmed) ? normalizeTagValue(trimmed) : `project:${normalizeTagValue(trimmed)}`
}

/**
 * The tag a capture carries when the caller named the work rather than the
 * anchors — the argument old callers still arrive on.
 *
 * A bare name gets `project:`. A value that already names a namespace keeps
 * the one it has, as `workLogTag` does: prefixing
 * `repo:github.com/owner/name` with `project:` writes a tag matching nothing
 * anybody will search for, and it is no better on this path than on the new
 * one. Existing callers keep working; they stop producing a tag nobody can
 * find.
 */
export const captureProjectTag = (project: string | null | undefined): string | undefined => {
  const trimmed = project?.trim()
  if (!trimmed) return undefined
  // Split on the first colon the way `normalizeTags` does, so a name that
  // merely contains one — `10:00 standup` — is still a bare name.
  const namespaced = /^([a-z][a-z0-9-]*):(.*)$/i.exec(trimmed)
  const namespace = namespaced ? namespaced[1]! : 'project'
  const rest = namespaced ? namespaced[2]!.trim() : trimmed
  return rest === '' ? undefined : `${normalizeTagValue(namespace)}:${normalizeTagValue(rest)}`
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
 * That is an agent. A person on the web has `/search`, the notes and tasks
 * screens and `/files` — this same information, presented properly, whenever
 * they want it — so the answer to a write is not where they should meet it, and
 * the reads that build it are spent on a field their screen never renders.
 *
 * So the question is not "did the document ask" but "is this answer the only
 * window this caller has". A Cognito session carries `sub` and is a person at a
 * screen; the MCP handler reaches this API under an IAM identity no browser can
 * obtain, and carries `userArn`. `requireMember` and `purgeCaller` already turn
 * on exactly that distinction, and this is the same one.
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

/**
 * One row of it: what changed, and the id that opens it.
 *
 * The `objectId` is the load-bearing half. Without it a reader who wants the
 * whole of a finding has only its title to go on, and the route from a title
 * back to an object runs through the tags — where a retired finding carries an
 * `objectId:` link to whatever replaced it. Following that link reads the
 * version that was superseded, confidently. The hook had to be taught this
 * separately; a row that carries its own id cannot be read the wrong way.
 */
export type LatelyRow = {
  objectId: string
  kind: string
  title: string
  snippet?: string
  tags: string[]
  updatedAt: string
}

export type LatelyNamespace = { namespace: string; tags: { tag: string; count: number }[] }

export type Lately = {
  /** What to do with a row. A list of ids says nothing about how to read one. */
  readWith: string
  recent: LatelyRow[]
  /**
   * Whether `recent` is short for a reason other than a quiet workspace.
   *
   * Without it the two are one shape. A window of the index filled with files
   * and directories, or a byte cap with no room in it, both come back as a
   * short list — and a reader whose only window on this workspace is this block
   * would take that for "nobody has written anything", which is the opposite of
   * what happened. So it is said rather than left to be inferred.
   */
  cutShort: boolean
  /**
   * Absent rather than empty when it could not be answered whole — the tags an
   * open cleanup job still owes a correction on have to come out first, and a
   * list that came up short is a list with one of those possibly still in it.
   * Present and empty when it *was* answered and this workspace uses no tags:
   * that is a fact, and it is a different one.
   */
  vocabulary?: LatelyNamespace[]
}

export const LATELY_READ_WITH =
  'what others changed here, not what you asked for: read one in full with get_object and the ' +
  'objectId on its row, and get_updates for the rest'

/**
 * Whether a row of `byWorkspaceUpdated` belongs in the block.
 *
 * Notes and tasks. That index carries files and directories too, and answering
 * with those would put a file in front of a caller who did not ask for one —
 * the rule `find_context` keeps, arrived at in #23, and worth no less here for
 * being arrived at somewhere else. Tombstones and files still being uploaded
 * are not news either: one is gone and the other is not there yet.
 */
export const belongsInLately = (object: {
  kind?: unknown
  deletedAt?: unknown
  pendingUntil?: unknown
}): boolean =>
  (LATELY_KINDS as readonly string[]).includes(String(object.kind)) &&
  !object.deletedAt &&
  !object.pendingUntil

/**
 * The block, packed to a byte cap: rows first, then as much vocabulary as fits.
 *
 * Rows first because they are the part that changes. The vocabulary is close to
 * the same on every call and a session that misses it once loses nothing; a row
 * dropped is a piece of news that has no second chance, since nothing here
 * keeps a cursor and nothing will offer it again.
 *
 * A row that does not fit ends the list rather than being skipped over. The
 * order is newest first and it means something — "here is what has happened,
 * most recent first" — so filling the gap with an older row that happens to be
 * shorter answers a different question.
 *
 * Nothing at all comes back as nothing, not as an empty block: an agent shown
 * an empty `recent` beside an absent `vocabulary` would read it as a quiet
 * workspace rather than as a cap with no room in it.
 */
export const packLately = (input: {
  rows: readonly LatelyRow[]
  /** Absent when the exclusion could not be applied. Not the same as none. */
  vocabulary?: readonly LatelyNamespace[]
  /** Whether the search ran out of pages before it had `shown` rows. */
  cutShort?: boolean
  shown: number
  snippetBytes: number
  cap: number
}): Lately | undefined => {
  const block: Lately = { readWith: LATELY_READ_WITH, recent: [], cutShort: Boolean(input.cutShort) }
  const overCap = () => utf8ByteLength(JSON.stringify(block)) > input.cap
  if (overCap()) return undefined

  for (const row of input.rows.slice(0, input.shown)) {
    block.recent.push({
      objectId: row.objectId,
      kind: row.kind,
      title: row.title,
      ...(row.snippet === undefined ? {} : { snippet: clampBytes(row.snippet, input.snippetBytes) }),
      tags: row.tags,
      updatedAt: row.updatedAt,
    })
    if (overCap()) {
      block.recent.pop()
      // A row that was found and would not fit is the same fact to a reader as
      // a row the search never reached: the list is short for a reason that is
      // not "nothing happened". Breaking here always leaves fewer rows than
      // were asked for, so this is unconditional.
      block.cutShort = true
      break
    }
  }

  if (input.vocabulary) {
    const namespaces: LatelyNamespace[] = []
    block.vocabulary = namespaces
    // An empty vocabulary is still bytes — the field name, and its brackets.
    // Assigning it and then only checking the cap inside the loop meant a list
    // with nothing in it was never checked at all, and a block already at the
    // cap came back over it.
    if (overCap()) {
      delete block.vocabulary
    } else {
      for (const group of input.vocabulary) {
        const tags: { tag: string; count: number }[] = []
        namespaces.push({ namespace: group.namespace, tags })
        // The heading costs bytes of its own, so a namespace can be the thing
        // that does not fit even before its first tag is counted.
        if (overCap()) {
          namespaces.pop()
          break
        }
        for (const tag of group.tags) {
          tags.push(tag)
          if (overCap()) {
            tags.pop()
            break
          }
        }
        // A namespace naming nothing is a heading over an empty list; the room
        // ran out inside it, so there is none for the next one either.
        if (tags.length === 0) {
          namespaces.pop()
          break
        }
      }
      // Answered and empty is a fact worth keeping — this workspace uses no
      // tags. Cut to nothing by the cap is not that fact, and says so by being
      // absent.
      if (namespaces.length === 0 && input.vocabulary.length > 0) delete block.vocabulary
    }
  }

  if (block.recent.length === 0 && block.vocabulary === undefined) return undefined
  return block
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

export type PlacementAdvice = {
  advice: string
  /** Purposes where the authoritative version belongs. Empty means "here". */
  canonicalIn: string[]
  /** Purposes whose readers may need their own copy. Candidates, not orders. */
  copyTo: string[]
  determined: boolean
}

/**
 * Where a finding belongs, given what it claims and who reads this workspace.
 *
 * Two lists rather than one, because they answer different questions. The
 * canonical home is where the authoritative version lives; a copy exists
 * because **a different set of people read a different workspace**, and a
 * pointer is worth nothing to someone who cannot follow it. Collapsing them
 * loses the second: an organization's convention recorded in the organization
 * workspace is canonical there and still never reaches the project teams.
 *
 * `copyTo` is a candidate list, not an instruction. Copied unconditionally,
 * every general lesson ends up in every workspace, which is the duplication
 * this exists to avoid.
 *
 * A call carrying an origin is a copy of something already placed, and returns
 * nothing to do: without that, following the advice from one workspace to the
 * next would bounce back and forth forever.
 */
export const placementAdvice = (args: {
  purpose?: string | null
  holds: string
  isCopy: boolean
  originRef?: string | null
  /**
   * Whether this workspace's own description is too large to be shown.
   *
   * Passed in rather than derived here: the arguments say what the *finding*
   * claims, and none of them can see the workspace row. The caller reads that
   * row anyway, so it is the one that can answer.
   */
  descriptionOversize?: boolean
}): PlacementAdvice => {
  // Before the copy branch, and before the undescribed one. A session that
  // cannot see which projects this workspace covers cannot tell whether "this
  // is that project" — and a copy is still being placed *somewhere*, so
  // answering "nothing further to place" would settle a question nobody could
  // answer. Everything else here reads the scope, which is what is missing.
  if (args.descriptionOversize) {
    return {
      advice:
        'This workspace\'s description is over the size limit, so its scope is not being shown ' +
        'and where this belongs cannot be worked out here. Do not decide from the scope: ask a ' +
        'person, and ask an admin to shorten it at /admin/settings.',
      canonicalIn: [],
      copyTo: [],
      determined: false,
    }
  }

  if (args.isCopy) {
    return {
      advice: `Recorded as a copy of what was first written in ${args.originRef ?? 'another workspace'}. Nothing further to place.`,
      canonicalIn: [],
      copyTo: [],
      determined: true,
    }
  }

  if (!args.purpose) {
    return {
      advice:
        'This workspace has not been described, so where else this belongs cannot be worked out. An admin should say who it is shared with, at /admin/settings.',
      canonicalIn: [],
      copyTo: [],
      determined: false,
    }
  }

  const table: Record<string, Record<string, { canonicalIn: string[]; copyTo: string[]; advice: string }>> = {
    project: {
      here: { canonicalIn: [], copyTo: [], advice: 'Specific to this project, and this is that project. It belongs here and nowhere else.' },
      organization: {
        canonicalIn: ['organization'],
        copyTo: [],
        advice: 'Declared to hold across the organization. The authoritative version belongs in the organization workspace; this one stays as this project\'s copy.',
      },
      anywhere: {
        canonicalIn: ['personal'],
        copyTo: ['organization'],
        advice: 'Declared to hold beyond any organization. The authoritative version belongs in the widest workspace you are on; the organization workspace wants its own copy if its readers would use it.',
      },
    },
    organization: {
      here: {
        canonicalIn: ['project'],
        copyTo: [],
        advice: 'Declared specific to one project. If a workspace for that project is connected, the authoritative version belongs there.',
      },
      organization: {
        canonicalIn: [],
        copyTo: ['project'],
        advice: 'This is the organization it holds for, so it is canonical here. The project workspaces want their own copies where their readers would use it - they cannot see this one.',
      },
      anywhere: {
        canonicalIn: ['personal'],
        copyTo: ['project'],
        advice: 'Declared to hold beyond this organization. The authoritative version belongs in the widest workspace you are on; project workspaces want copies where their readers would use it.',
      },
    },
    personal: {
      here: {
        canonicalIn: ['project'],
        copyTo: [],
        advice: 'Declared specific to one project. If a workspace for that project is connected, the authoritative version belongs there and what stays here is your own trace of it.',
      },
      organization: {
        canonicalIn: ['organization'],
        copyTo: ['project'],
        advice: 'Declared to hold across an organization. The authoritative version belongs in that organization\'s workspace; its project workspaces want copies where their readers would use it.',
      },
      anywhere: {
        canonicalIn: [],
        copyTo: ['organization', 'project'],
        advice: 'Holds anywhere, and this is the widest workspace you are on, so it is canonical here. Narrower workspaces want their own copies where their readers would use it - the people who read them cannot see this one.',
      },
    },
  }

  const row = table[args.purpose]?.[args.holds]
  if (!row) {
    return {
      advice: `Unrecognised combination of purpose ${args.purpose} and holds ${args.holds}.`,
      canonicalIn: [],
      copyTo: [],
      determined: false,
    }
  }
  return { ...row, determined: true }
}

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

export type VocabularySignal = {
  kind: 'near-duplicate' | 'over-broad' | 'redundant' | 'orphan'
  tags: string[]
  detail: string
}

/**
 * Where the vocabulary needs a hand, stated as evidence rather than as verdicts.
 *
 * The server can see that two tags are spelt alike, that one excludes almost
 * nothing, that two never appear apart. It cannot see whether they mean the
 * same thing — that is the judgement, and it belongs to whoever is doing the
 * tidying, not to a threshold in a comparison.
 *
 * So every signal here says what was observed and leaves the conclusion open.
 */
export const vocabularySignals = (input: {
  tags: readonly { tag: string; count: number }[]
  pairs: readonly { pair: string; count: number }[]
  totalObjects: number
}): VocabularySignal[] => {
  const signals: VocabularySignal[] = []
  const topics = input.tags.filter((entry) => entry.tag.startsWith(`${TOPIC_NAMESPACE}:`))
  const countOf = new Map(input.tags.map((entry) => [entry.tag, entry.count]))

  // What the transaction maintains is not somebody's vocabulary to tidy, and
  // `retag` refuses to touch it — reporting it would be advice nobody can act
  // on. `userId:` in particular is on everything by construction, so it would
  // otherwise be the loudest signal here and the least useful.
  const MACHINE = /^(userId|objectId|origin|at|holds|status|user|agent|finishedBy):/
  for (const entry of input.tags) {
    if (MACHINE.test(entry.tag)) continue
    if (isOverBroad(entry.count, input.totalObjects)) {
      signals.push({
        kind: 'over-broad',
        tags: [entry.tag],
        detail: `on ${entry.count} of ${input.totalObjects} — excludes almost nothing, so it cannot bring anything to mind`,
      })
    }
  }

  // Spelt alike and never used together: two names for one thing is the
  // ordinary explanation, since a writer who meant both would have used both.
  const together = new Set(input.pairs.filter((p) => p.count > 0).map((p) => p.pair))
  for (let i = 0; i < topics.length; i += 1) {
    for (let j = i + 1; j < topics.length; j += 1) {
      const [a, b] = [topics[i]!.tag, topics[j]!.tag]
      const pair = [a, b].sort().join('|')
      if (together.has(pair)) continue
      if (similarity(a, b) < 0.6) continue
      signals.push({
        kind: 'near-duplicate',
        tags: [a, b],
        detail: 'spelt alike and never recorded together',
      })
    }
  }

  for (const { pair, count } of input.pairs) {
    const [a, b] = pair.split('|')
    if (!a || !b) continue
    for (const [tag, other] of [
      [a, b],
      [b, a],
    ] as const) {
      if (isRedundant(count, countOf.get(tag) ?? 0)) {
        signals.push({
          kind: 'redundant',
          tags: [tag, other],
          detail: `${tag} has never appeared without ${other} — one of them may be doing no work`,
        })
      }
    }
  }

  for (const entry of topics) {
    if (entry.count === 1) {
      signals.push({
        kind: 'orphan',
        tags: [entry.tag],
        detail: 'used once — either it is precise and will grow, or it belongs with something else',
      })
    }
  }

  return signals
}
