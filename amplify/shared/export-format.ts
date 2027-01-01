/**
 * What an export archive is, how to tell a whole one from a broken one, and the
 * Markdown a person reads beside it.
 *
 * Pure, and deliberately so. The same checks run in three places that share
 * nothing else — `pnpm export:verify` on a laptop with no AWS credentials, the
 * import Lambda before it writes a single row, and the tests — and a rule about
 * what a sound archive is that lived in any one of them would be a rule the
 * other two could quietly disagree with. So nothing here reaches the network:
 * the caller hands over a function that reads a file by its path in the
 * archive, and gets back everything that is wrong with it. The export runs the
 * per-page and per-name rules too, on what it has just read, before it writes
 * a file that would fail them.
 *
 * **Version 3 is pages and the files on them** (#165). Version 2 (#124) was
 * pages alone: one file per page under `pages/`, the name rows in `names.json`,
 * the `Sequence` rows in `sequence.json`, and as before `workspace.json` and
 * `audit.json`. Version 3 adds `files.json` — the `PageFile` rows whose bytes
 * the export found, every one carried as `ready` — and each file's bytes under
 * `files/{fileId}`, listed in the manifest like every other file, so the one
 * rule that catches a changed byte catches it there too. A row the export
 * found no usable bytes for is not carried, and is named in
 * `files-not-carried.json` with why (`ArchiveFileNotCarried`): a `pending` one
 * that was never uploaded as information, and a `ready` one whose bytes were
 * gone or of another size as a gap — an export only finishes with one of those
 * when the person asked it to (`acceptMissingFiles`), and `export:verify`
 * calls such an archive incomplete. A page body still lives in its revision
 * item. Version 2 is still read, as an archive with no files; the export only
 * writes 3. Version 1 — the archive of objects, tasks and files — is refused by
 * name, because #117 §10 builds no way from that model to this one.
 *
 * **The JSON is the archive; the Markdown is a view of it.** An import reads
 * the JSON and never `markdown/`. The Markdown is still listed in the manifest
 * and checked like every other file, because a person reading a tampered copy
 * deserves to be told so as much as a machine does.
 *
 * The archive is a **logical** form rather than the rows as DynamoDB holds
 * them. No index key is written (`wsUpdatedSk`, `typeStatusPk`, `keywordPk`,
 * `actorPk`, …), nor anything derived from what is written — `normalizedTitle`,
 * `snippet`, `contentBytes`, a page's cached `keywords`, `indexedRevisionId`,
 * `commentSk`, and the whole of `KeywordStat`. Those are rebuilt by whoever
 * reads the archive, from the same builders the writers use. That is what lets
 * a storage migration be absorbed by the exporter instead of by every archive
 * ever made.
 */
import { createHash } from 'node:crypto'

import {
  COMMENT_KINDS,
  ISSUE_SEQUENCE,
  MAX_PAGE_CONTENT_BYTES,
  PAGE_FORMATS,
  PAGE_STATUSES,
  PAGE_TYPES,
  SEED_SEQUENCE,
} from './constants'
import type { PageType } from './constants'
import { utf8ByteLength } from './content'
import { contentTypeOf, fileNameProblem, fileSizeProblem, isFileId } from './files'
import { documentName, issueName, normalizeName, titleProblem } from './keys'
import { SUPPORTED_LOCALES } from './decisions'
import { formatOf, formatProblem, keywordsOf } from './page-format'
import { keywordRefusal } from './wikitext'

/**
 * Bumped when a reader of version N could misread version N+1. An importer
 * refuses one it does not know.
 *
 * Version 4 is version 3 with the language an unfinished seeding is being
 * written in (`workspace.json`'s `seedLocale`, #174). A version-3 reader would
 * take the field as unknown and ignore it, and the next connection there
 * would finish the seeding in whatever language its member saved — beside a
 * `Home` of the other set, with links to nothing. Under version 4 that reader
 * refuses the archive instead.
 *
 * The export writes 4 only when it has to (`formatVersionFor`): when the
 * workspace's seeding is unfinished and its language is kept. Everything else
 * stays version 3, without the field, so an archive that would mean the same
 * to an older reader still imports there. A finished seeding never runs
 * again, so its language is nothing an import needs.
 */
export const FORMAT_VERSION = 4

/**
 * Version 5 is version 4 with redacted history (#231): a past revision or a
 * comment whose words were taken out, carried as the record it still is —
 * `redactedAt`, `redactedByActorId`, and an empty title and body — and a
 * deleted page an administrator purged, carried with `purgedAt`, its title
 * empty and all of its history redacted. A version-4
 * reader would take those fields as unknown and import the empty records as
 * an edit that blanked a page and a comment hidden with nothing in it, the
 * redaction lost. Under version 5 that reader refuses the archive instead.
 *
 * Written only when the archive holds a redaction; then whether `seedLocale`
 * is there is what the workspace says, rather than what the version says.
 */
export const REDACTION_FORMAT_VERSION = 5

/** Version 3: pages and the files on them (#165), and no seed language. */
export const FILES_FORMAT_VERSION = 3

/** The version before files were carried (#124), still read as an archive with none. */
export const PAGES_ONLY_FORMAT_VERSION = 2

/**
 * Every version this reader takes. The export writes `FILES_FORMAT_VERSION`,
 * `FORMAT_VERSION` or `REDACTION_FORMAT_VERSION`.
 */
export const READABLE_FORMAT_VERSIONS: readonly number[] = [
  PAGES_ONLY_FORMAT_VERSION,
  FILES_FORMAT_VERSION,
  FORMAT_VERSION,
  REDACTION_FORMAT_VERSION,
]

/** Whether an archive of this version carries `files.json` and the bytes it names. */
export const carriesFiles = (formatVersion: unknown): boolean =>
  formatVersion === FILES_FORMAT_VERSION ||
  formatVersion === FORMAT_VERSION ||
  formatVersion === REDACTION_FORMAT_VERSION

/**
 * Whether an archive of this version may carry a seed language: version 4
 * always does, version 5 when the seeding is unfinished, and no other may.
 */
export const carriesSeedLocale = (formatVersion: unknown): boolean =>
  formatVersion === FORMAT_VERSION || formatVersion === REDACTION_FORMAT_VERSION

/** Whether an archive of this version may carry a redacted revision or comment (#231). */
export const carriesRedactions = (formatVersion: unknown): boolean => formatVersion === REDACTION_FORMAT_VERSION

/**
 * The version an archive whose `workspace.json` is this is written in, given
 * whether any page in it carries a redaction. The lowest that holds it, so an
 * archive with nothing redacted is byte for byte what it was before #231.
 */
export const formatVersionFor = (workspace: ArchiveWorkspace, redacted = false): number =>
  redacted ? REDACTION_FORMAT_VERSION : workspace.seedLocale === undefined ? FILES_FORMAT_VERSION : FORMAT_VERSION

/** The version every archive of objects, tasks and files was written in, before the wiki. */
export const PRE_WIKI_FORMAT_VERSION = 1

/** Why a version-1 archive is refused, said the same way by the verifier and the import. */
export const PRE_WIKI_REFUSAL =
  'formatVersion 1 is an archive of the model before the wiki (objects, tasks and files), which this' +
  ' deployment no longer has. It cannot be imported: there is no way from that model to pages (#117 §10)'

/** Every `Sequence` row an archive may carry. Anything else means the format has to be thought about again. */
export const ARCHIVED_SEQUENCES: readonly string[] = [ISSUE_SEQUENCE, SEED_SEQUENCE]

export type ArchiveFile = {
  /** Relative to the archive's own root, with `/` separators. */
  path: string
  size: number
  /** Lower-case hex. */
  sha256: string
}

/**
 * Who a recorded actor id was, in the deployment the archive came from.
 *
 * The ids are written into the archive exactly as they were. Rewriting them
 * onto whoever imports is the importer's job; what the archive owes it is
 * enough to say, afterwards, who each of the originals had been.
 */
export type ArchiveActor = {
  actorId: string
  /** False when no `Member` row named this id at export time. */
  member: boolean
  role?: string
  status?: string
  displayName?: string
  email?: string
}

export type ArchiveCounts = {
  pages: number
  /** Of those, the ones deleted: carried with their whole history, and in no listing. */
  deletedPages: number
  revisions: number
  /** Comments, not counting events. */
  comments: number
  /** Of those, the ones hidden. */
  hiddenComments: number
  /** Status changes, as the timeline records them. */
  events: number
  names: number
  sequences: number
  auditEvents: number
  /** Version 3 on: the files carried, each as a row in `files.json` and its bytes under `files/`. */
  files?: number
  /** Version 3 on: every row in `files-not-carried.json`, whatever the reason. */
  filesNotCarried?: number
  /**
   * Version 3 on: of those, the `ready` ones — files that had been usable and
   * whose bytes the export did not find whole. Zero unless the export was told
   * to finish without them (`acceptMissingFiles`).
   */
  filesMissing?: number
}

export type Manifest = {
  formatVersion: number
  exportId: string
  exportedAt: string
  completedAt: string
  source: { workspaceRef?: string; purpose?: string; label?: string }
  actors: ArchiveActor[]
  counts: ArchiveCounts
  /** Every file in the archive except `manifest.json` itself. */
  files: ArchiveFile[]
}

export type ArchiveWorkspace = {
  label?: string
  purpose?: string
  projectScope?: string[]
  describedBy?: string
  describedAt?: string
  /**
   * The language the seed pages are being written in (#174), carried so that
   * a workspace exported while seeding was unfinished finishes in the same
   * set after an import. Absent in an archive from before it, or from a
   * workspace that never had one; an import then removes it, and seeding goes
   * by the pages the archive brought.
   */
  seedLocale?: string
}

/** One revision, body and all. `contentBytes` is not carried: it is the body's length. */
export type ArchiveRevision = {
  revisionId: string
  parentRevisionId?: string
  /** The title and type as of this revision, so a rename stays in the history. */
  title: string
  type: string
  content: string
  /**
   * What `content` is written in (#339): `svg`, or absent for Markdown, as
   * the revision row records it. Optional without a new format version: an
   * archive from before it has only Markdown, and a reader from before it
   * passes over a field it does not read.
   */
  format?: string
  createdAt: string
  createdByActorId: string
  createdByAgent?: string
  /**
   * Version 5 on: when this past revision's title and body were taken out, and
   * by whom (#231). Both or neither; with them the title and body are empty,
   * and the revision is never the page's current one.
   */
  redactedAt?: string
  redactedByActorId?: string
}

/** Whether a revision or a comment in an archive is one whose words were taken out (#231). */
export const isRedacted = (record: { redactedAt?: string } | null | undefined): boolean =>
  record?.redactedAt !== undefined

/** Whether anything in a page's record is redacted — or the page purged — which is what makes its archive version 5. */
export const pageHasRedaction = (page: Pick<ArchivePage, 'revisions' | 'comments' | 'purgedAt'>): boolean =>
  page.purgedAt !== undefined || page.revisions.some(isRedacted) || page.comments.some(isRedacted)

/**
 * One row of a page's thread: a comment, or an event recording a status
 * change. Hidden comments are carried like any other — hiding is not deleting.
 * `commentSk` is not carried: it is `{createdAt}#{commentId}`.
 */
export type ArchiveComment = {
  commentId: string
  kind: string
  createdAt: string
  createdByActorId: string
  createdByAgent?: string
  body?: string
  /** A comment's; an event has none. */
  status?: string
  resolvedRevisionId?: string
  /** The revision a page write posted this comment with (#131). */
  postedWithRevisionId?: string
  hiddenAt?: string
  hiddenByActorId?: string
  restoredAt?: string
  restoredByActorId?: string
  /**
   * Version 5 on: when this comment's body was taken out, and by whom (#231).
   * Both or neither; with them it is a comment, inactive, its body empty.
   */
  redactedAt?: string
  redactedByActorId?: string
  /** An event's. */
  fromStatus?: string
  toStatus?: string
}

/**
 * A keyword the current revision declares, and when this page started linking
 * it, as its posting row said.
 *
 * `linkedAt` is absent when the row was not there yet: the page had been
 * written and its keyword rows had not caught up. An import writes that row
 * with the current revision's `createdAt`, which is the time the catch-up
 * itself would have given it (#118 §8-10).
 */
export type ArchiveKeyword = { keyword: string; linkedAt?: string }

export type ArchivePage = {
  pageId: string
  type: string
  status: string
  title: string
  issueNumber?: number
  currentRevisionId: string
  createdAt: string
  updatedAt: string
  /**
   * When the page was last created, given a new body or marked useful
   * (#266), where the row had it. Optional and without a new format version:
   * a reader from before it passes over a field it does not read, and an
   * archive without it — older, or of a page the sweep had not reached — is
   * imported with `updatedAt` in its place, which is what the sweep gives too.
   */
  lastActiveAt?: string
  createdByActorId?: string
  lastEditedByActorId?: string
  deletedAt?: string
  /**
   * What the page row counted, carried so the archive can be checked against
   * the comments it holds (#124 §1). The import does not copy them; it counts
   * the comments it writes, which the check has already said agree.
   */
  commentCount: number
  activeCommentCount: number
  /** In the order the current body declares them. */
  keywords: ArchiveKeyword[]
  /** The chain from the first revision to `currentRevisionId`, oldest first. */
  revisions: ArchiveRevision[]
  /** The whole thread, events and hidden comments included, in the order it happened. */
  comments: ArchiveComment[]
  /**
   * Version 5 on: when an administrator purged this deleted page (#231) — or
   * began to, for one still being purged when it was exported. With it the
   * title is empty, every revision and every comment is redacted, and it
   * declares no keyword; an import writes it purged.
   */
  purgedAt?: string
}

/** A `PageName` row. When the name was taken cannot be derived from anything else, so it is carried. */
export type ArchiveName = { name: string; pageId: string; createdAt: string }

/** A `Sequence` row: `issue` with its `value`, `seeds` with its `completedAt`. */
export type ArchiveSequence = { name: string; value?: number; completedAt?: string }

/**
 * A `PageFile` row, as the archive carries it (#165): always one whose bytes
 * are in the archive, so always `ready` and the status is not written.
 * `readyAt` is the source row's, and absent for a `pending` row the export
 * found the bytes of — the archive does not invent a time it never saw.
 */
export type ArchivePageFile = {
  fileId: string
  pageId: string
  name: string
  contentType: string
  sizeBytes: number
  createdAt: string
  readyAt?: string
  createdByActorId: string
  createdByAgent?: string
}

/** Why a `PageFile` row is in `files-not-carried.json` rather than `files.json`. */
export const NOT_CARRIED_REASONS = ['missing', 'size-mismatch', 'never-uploaded'] as const
export type NotCarriedReason = (typeof NOT_CARRIED_REASONS)[number]

/**
 * A `PageFile` row the export found no usable bytes for, as the archive
 * records it (#165): enough to say which file it was, and why it is not here.
 *
 * - `ready` and `missing`: the row said the bytes had been seen, and there
 *   were none at `files/{fileId}`.
 * - `size-mismatch`, either status: there were bytes, `foundBytes` of them,
 *   and not the `sizeBytes` the row declares.
 * - `pending` and `never-uploaded`: an upload was asked for and never sent.
 *
 * A `ready` entry is a gap in the backup, and is what makes an archive
 * incomplete; a `pending` one was never a usable file, and is information.
 */
export type ArchiveFileNotCarried = {
  fileId: string
  pageId: string
  name: string
  sizeBytes: number
  status: 'ready' | 'pending'
  reason: NotCarriedReason
  foundBytes?: number
}

/** Whether a file not carried is one the archive is incomplete without: one that had been `ready`. */
export const isMissingFile = (entry: ArchiveFileNotCarried): boolean => entry.status === 'ready'

export type ArchiveAuditEvent = {
  eventId: string
  occurredAt: string
  actorId: string
  action: string
  objectId?: string
  jobId?: string
  note?: string
}

export const MANIFEST_PATH = 'manifest.json'
export const WORKSPACE_PATH = 'workspace.json'
export const AUDIT_PATH = 'audit.json'
export const NAMES_PATH = 'names.json'
export const SEQUENCE_PATH = 'sequence.json'
export const MARKDOWN_INDEX_PATH = 'markdown/index.md'
export const FILES_PATH = 'files.json'
export const FILES_NOT_CARRIED_PATH = 'files-not-carried.json'
export const pagePath = (pageId: string): string => `pages/${pageId}.json`
const PAGE_FILE = /^pages\/([^/]+)\.json$/

/** Where a carried file's bytes are in the archive: by id, as they are in the bucket. */
export const fileBytesPath = (fileId: string): string => `files/${fileId}`
const FILE_BYTES = /^files\/([^/]+)$/

/** Whether a path is a file's bytes, which the import checks by size before the hold and by hash when it writes them. */
export const isFileBytesPath = (path: string): boolean => FILE_BYTES.test(path)

/** The page ids an archive lists, in the order an import walks them. */
export const pageIdsOf = (files: readonly ArchiveFile[]): string[] =>
  files
    .map((file) => PAGE_FILE.exec(file.path)?.[1])
    .filter((pageId): pageId is string => pageId !== undefined)
    .sort()

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex')

/** The same serialisation everywhere, so an unchanged page is an unchanged file. */
export const serialise = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

// ---------------------------------------------------------------------------
// One page, on its own
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

/**
 * A time as `Date.prototype.toISOString` writes it, which is how every writer
 * here writes one.
 *
 * Not merely something `Date.parse` accepts: a time is spliced into sort keys
 * (`wsUpdatedSk`, `commentSk`, `linkedSk`, `actorSk`, the audit's `eventSk`),
 * where it is compared as a string, and "October 3" parses and sorts before
 * every key the writers made.
 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

const isIsoTime = (value: unknown): value is string =>
  typeof value === 'string' && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))

const SHA256_HEX = /^[0-9a-f]{64}$/

/** A comment's two states. The same words a page's are, and not the same thing. */
const COMMENT_STATUSES: readonly string[] = ['active', 'inactive']

/**
 * The presence and type of each field of one record, as sentences that name
 * the field.
 *
 * One small vocabulary, so that every record type below is a plain list of its
 * fields and what each has to be — which is the thing a reader checks against
 * what the import reads. `label` is put in front of every sentence, so a
 * problem inside a page says which revision or comment it is about.
 */
const fieldsOf = (record: Record<string, unknown>, label: string, problems: string[]) => {
  const say = (problem: string) => problems.push(`${label}${problem}`)
  const present = (name: string, required: boolean): boolean => {
    if (record[name] !== undefined) return true
    if (required) say(`${name} is missing`)
    return false
  }
  const describe = (value: unknown): string => JSON.stringify(value) ?? String(value)
  return {
    /** A string that becomes part of a key or names a row: never empty. */
    id(name: string, required = true) {
      if (!present(name, required)) return
      const value = record[name]
      if (typeof value !== 'string' || value === '') say(`${name} is ${describe(value)}, not a non-empty string`)
    },
    /** A string carried as it is: a title, a body. May be empty. */
    text(name: string, required = true) {
      if (!present(name, required)) return
      if (typeof record[name] !== 'string') say(`${name} is ${describe(record[name])}, not a string`)
    },
    time(name: string, required = true) {
      if (!present(name, required)) return
      if (!isIsoTime(record[name])) say(`${name} is ${describe(record[name])}, not an ISO 8601 time`)
    },
    oneOf(name: string, values: readonly string[], required = true) {
      if (!present(name, required)) return
      if (!values.includes(record[name] as string)) {
        say(`${name} is ${describe(record[name])}, not one of ${values.join(', ')}`)
      }
    },
    count(name: string, required = true) {
      if (!present(name, required)) return
      if (!isCount(record[name])) say(`${name} is ${describe(record[name])}, not a whole number from 0`)
    },
    positive(name: string, required = true) {
      if (!present(name, required)) return
      if (!isPositiveInteger(record[name])) say(`${name} is ${describe(record[name])}, not a whole number from 1`)
    },
    list(name: string): unknown[] | undefined {
      if (!present(name, true)) return undefined
      const value = record[name]
      if (Array.isArray(value)) return value
      say(`${name} is ${describe(value)}, not a list`)
      return undefined
    },
  }
}

/**
 * Whether every field of a page's record that an import reads is there and of
 * the type it reads it as.
 *
 * Traced from what the import does with each record, not from what the export
 * happens to write: the strings that become key parts or are normalised (the
 * ids, `title` — held to the rule the writers hold it to — the keyword), the
 * times spliced into sort keys, the values an index key is built from (`type`,
 * `status`, `kind`), and the numbers. An
 * archive that verified without one of these was taken in, held the
 * workspace, wrote some of a page's rows, and then threw building the page row
 * — leaving a deployment half-written under a hold no re-run could get past.
 *
 * Fields that only the archive carries for a person to read — `createdByAgent`,
 * the actor ids an import rewrites to its owner — are still checked for type
 * when present, because a number where a string belongs is a file somebody
 * edited, and the import copies some of them as they are.
 */
export const pageShapeProblems = (value: unknown): string[] => {
  const problems: string[] = []
  if (!isRecord(value)) return ['not a page record']
  const page = fieldsOf(value, '', problems)
  page.id('pageId')
  page.oneOf('type', PAGE_TYPES)
  page.oneOf('status', PAGE_STATUSES)
  page.text('title')
  page.time('purgedAt', false)
  // The same rule the writers hold a title to: an empty one is an empty sort key.
  // A purged page's is empty, and has no sort key to be (#231).
  if (
    typeof value.title === 'string' &&
    value.purgedAt === undefined &&
    (PAGE_TYPES as readonly string[]).includes(value.type as string)
  ) {
    const problem = titleProblem(value.type as PageType, value.title)
    if (problem !== undefined) problems.push(`title: ${problem}`)
  }
  page.positive('issueNumber', false)
  page.id('currentRevisionId')
  page.time('createdAt')
  page.time('updatedAt')
  page.time('lastActiveAt', false)
  page.id('createdByActorId', false)
  page.id('lastEditedByActorId', false)
  page.time('deletedAt', false)
  page.count('commentCount')
  page.count('activeCommentCount')

  const revisions = page.list('revisions') ?? []
  revisions.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`revisions[${at}] is not a record`)
      return
    }
    const label = `revision ${typeof entry.revisionId === 'string' ? entry.revisionId : `[${at}]`}: `
    const revision = fieldsOf(entry, label, problems)
    revision.id('revisionId')
    revision.id('parentRevisionId', false)
    revision.text('title')
    revision.oneOf('type', PAGE_TYPES)
    revision.text('content')
    revision.oneOf('format', PAGE_FORMATS, false)
    revision.time('createdAt')
    revision.id('createdByActorId')
    revision.text('createdByAgent', false)
    revision.time('redactedAt', false)
    revision.id('redactedByActorId', false)
  })

  const comments = page.list('comments') ?? []
  comments.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`comments[${at}] is not a record`)
      return
    }
    const label = `${entry.kind === 'event' ? 'event' : 'comment'} ${typeof entry.commentId === 'string' ? entry.commentId : `[${at}]`}: `
    const comment = fieldsOf(entry, label, problems)
    const isEvent = entry.kind === 'event'
    comment.id('commentId')
    comment.oneOf('kind', COMMENT_KINDS)
    comment.time('createdAt')
    comment.id('createdByActorId')
    comment.text('createdByAgent', false)
    // A comment is something said; an event's body is the line the timeline shows.
    comment.text('body', !isEvent)
    // Which index a comment is in is built from its status, and an event has none.
    comment.oneOf('status', COMMENT_STATUSES, !isEvent)
    comment.id('resolvedRevisionId', false)
    comment.id('postedWithRevisionId', false)
    comment.time('hiddenAt', false)
    comment.id('hiddenByActorId', false)
    comment.time('restoredAt', false)
    comment.id('restoredByActorId', false)
    comment.time('redactedAt', false)
    comment.id('redactedByActorId', false)
    comment.oneOf('fromStatus', PAGE_STATUSES, isEvent)
    comment.oneOf('toStatus', PAGE_STATUSES, isEvent)
  })

  const keywords = page.list('keywords') ?? []
  keywords.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`keywords[${at}] is not a record`)
      return
    }
    const keyword = fieldsOf(entry, `keywords[${at}]: `, problems)
    keyword.id('keyword')
    keyword.time('linkedAt', false)
  })
  return problems
}

/**
 * Every `names.json` row's fields: the name is the key, and all three are
 * written into the row as they are.
 */
export const nameShapeProblems = (value: unknown): string[] => {
  if (!Array.isArray(value)) return ['not a list']
  const problems: string[] = []
  value.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`row [${at}] is not a record`)
      return
    }
    const row = fieldsOf(entry, `row ${typeof entry.name === 'string' ? entry.name : `[${at}]`}: `, problems)
    row.id('name')
    row.id('pageId')
    row.time('createdAt')
  })
  return problems
}

/** Every `audit.json` event's fields. `occurredAt` and `eventId` are its sort key. */
export const auditShapeProblems = (value: unknown): string[] => {
  if (!Array.isArray(value)) return ['not a list']
  const problems: string[] = []
  value.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`event [${at}] is not a record`)
      return
    }
    const event = fieldsOf(entry, `event ${typeof entry.eventId === 'string' ? entry.eventId : `[${at}]`}: `, problems)
    event.id('eventId')
    event.time('occurredAt')
    event.id('actorId')
    event.id('action')
    event.text('objectId', false)
    event.text('jobId', false)
    event.text('note', false)
  })
  return problems
}

/** `workspace.json`, whose fields an import sets on the `Workspace` row as they are. */
export const workspaceShapeProblems = (value: unknown): string[] => {
  if (!isRecord(value)) return ['not a JSON object']
  const problems: string[] = []
  const workspace = fieldsOf(value, '', problems)
  // Not held to the one-line rule an admin's save is (#113). This verifier also
  // checks an export before it is written, so refusing here would leave a
  // workspace whose label an earlier version accepted unable to make a backup,
  // and that backup unable to be restored. What a label could do on a line of
  // its own is stopped where it is printed: `identityText` folds it.
  workspace.text('label', false)
  workspace.text('purpose', false)
  workspace.id('describedBy', false)
  workspace.time('describedAt', false)
  if (value.seedLocale !== undefined && !(SUPPORTED_LOCALES as readonly unknown[]).includes(value.seedLocale)) {
    problems.push(`seedLocale is ${JSON.stringify(value.seedLocale)}, not one of ${SUPPORTED_LOCALES.join(', ')}`)
  }
  if (value.projectScope !== undefined) {
    if (!Array.isArray(value.projectScope) || !value.projectScope.every((entry) => typeof entry === 'string')) {
      problems.push(`projectScope is ${JSON.stringify(value.projectScope)}, not a list of strings`)
    }
  }
  return problems
}

/**
 * Whether `seedLocale` is where the version says it is (#174).
 *
 * Version 4 means exactly "an unfinished seeding, and its language": so it
 * carries `seedLocale`, and no `seeds` row. An earlier version carries no
 * `seedLocale` — a reader of that version would ignore one, which is the
 * mistake version 4 exists to prevent, so an archive that claims an older
 * version and has one is not what any export writes. Version 5 (#231) is
 * written for its redactions whatever the seeding, so it carries `seedLocale`
 * when the seeding is unfinished and not otherwise.
 */
const seedLocaleProblems = (formatVersion: unknown, workspace: unknown, sequences: unknown): string[] => {
  if (!isRecord(workspace)) return []
  const has = workspace.seedLocale !== undefined
  if (!carriesSeedLocale(formatVersion)) {
    return has ? [`seedLocale is there, and a version-${String(formatVersion)} archive carries no seed language`] : []
  }
  const problems: string[] = []
  if (!has && formatVersion === FORMAT_VERSION) {
    problems.push(`a version-${String(formatVersion)} archive carries seedLocale, and this one has none`)
  }
  const unfinished = has || formatVersion === FORMAT_VERSION
  if (unfinished && Array.isArray(sequences) && sequences.some((row) => isRecord(row) && row.name === SEED_SEQUENCE)) {
    problems.push(
      `seedLocale is there beside a ${SEED_SEQUENCE} row: a version-${String(formatVersion)} archive is of a seeding not yet finished`,
    )
  }
  return problems
}

/**
 * Every `files.json` row's fields, held to the rules a file is written under
 * (#165).
 *
 * The same rules `requestFileUpload` applies, from `shared/files.ts`, because
 * an import writes these rows as they are and the screen and `fileUrl` read
 * them as rows a writer made: the id is a UUID — it is the whole of the
 * bucket key — the name is one line and already trimmed, the type is a media
 * type as `contentTypeOf` folds it, and the size is one a file may have.
 */
export const pageFileShapeProblems = (value: unknown): string[] => {
  if (!Array.isArray(value)) return ['not a list']
  const problems: string[] = []
  value.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`row [${at}] is not a record`)
      return
    }
    const label = `file ${typeof entry.fileId === 'string' ? entry.fileId : `[${at}]`}: `
    const row = fieldsOf(entry, label, problems)
    row.id('fileId')
    if (typeof entry.fileId === 'string' && entry.fileId !== '' && !isFileId(entry.fileId)) {
      problems.push(`${label}fileId is not a UUID, which is what names a file's bytes`)
    }
    row.id('pageId')
    row.id('name')
    if (typeof entry.name === 'string' && entry.name !== '') {
      const problem = fileNameProblem(entry.name)
      if (problem) problems.push(`${label}name: ${problem}`)
      else if (entry.name !== entry.name.trim()) problems.push(`${label}name has space around it, which a writer trims`)
    }
    row.id('contentType')
    if (typeof entry.contentType === 'string' && entry.contentType !== '') {
      const type = contentTypeOf(entry.contentType)
      if ('problem' in type) problems.push(`${label}contentType: ${type.problem}`)
      else if (type.contentType !== entry.contentType) {
        problems.push(`${label}contentType is ${JSON.stringify(entry.contentType)}, not as a writer stores it (${type.contentType})`)
      }
    }
    if (entry.sizeBytes === undefined) problems.push(`${label}sizeBytes is missing`)
    else if (typeof entry.sizeBytes !== 'number') {
      problems.push(`${label}sizeBytes is ${JSON.stringify(entry.sizeBytes)}, not a number`)
    } else {
      const problem = fileSizeProblem(entry.sizeBytes)
      if (problem) problems.push(`${label}${problem}`)
    }
    row.time('createdAt')
    row.time('readyAt', false)
    row.id('createdByActorId')
    row.text('createdByAgent', false)
  })
  return problems
}

/**
 * Every `files-not-carried.json` row's fields, and that its status and reason
 * go together: `never-uploaded` is only ever a `pending` row's, `missing` only
 * a `ready` one's, and `foundBytes` is there exactly when bytes of another
 * size were.
 */
export const notCarriedShapeProblems = (value: unknown): string[] => {
  if (!Array.isArray(value)) return ['not a list']
  const problems: string[] = []
  value.forEach((entry, at) => {
    if (!isRecord(entry)) {
      problems.push(`row [${at}] is not a record`)
      return
    }
    const label = `file ${typeof entry.fileId === 'string' ? entry.fileId : `[${at}]`}: `
    const row = fieldsOf(entry, label, problems)
    row.id('fileId')
    if (typeof entry.fileId === 'string' && entry.fileId !== '' && !isFileId(entry.fileId)) {
      problems.push(`${label}fileId is not a UUID, which is what names a file's bytes`)
    }
    row.id('pageId')
    row.id('name')
    row.positive('sizeBytes')
    row.oneOf('status', ['ready', 'pending'])
    row.oneOf('reason', NOT_CARRIED_REASONS)
    row.count('foundBytes', entry.reason === 'size-mismatch')
    if (entry.reason === 'never-uploaded' && entry.status === 'ready') {
      problems.push(`${label}is ready, and never-uploaded is only a pending file's reason`)
    }
    if (entry.reason === 'missing' && entry.status === 'pending') {
      problems.push(`${label}is pending, and missing is only a ready file's reason (a pending one is never-uploaded)`)
    }
    if (entry.reason !== 'size-mismatch' && entry.foundBytes !== undefined) {
      problems.push(`${label}has foundBytes, and only a size-mismatch found any`)
    }
  })
  return problems
}

/**
 * Everything wrong with one page's record, as sentences.
 *
 * Run by the verifier on every page file, and by the export on every page it
 * has just read and before it writes the file, so an export that would produce
 * a page the verifier refuses fails there instead of finishing an archive.
 *
 * 0. Every field is there and of its type (`pageShapeProblems`). A record that
 *    fails that is not looked at further: the rules below read those fields.
 * 1. Its revisions form one chain: from `currentRevisionId`, through
 *    `parentRevisionId`, to a revision with no parent — every link present, no
 *    loop, and nothing in the list that is not on it.
 * 2. The keywords it carries are exactly what its current body declares, in
 *    the order it declares them, and that body is one a page may have — the
 *    checks `validateContent` makes when a page is written.
 * 3. Every comment or event that names a `resolvedRevisionId` names one of its
 *    revisions. A revision that committed after the page was read would be
 *    named by a comment read after it, and the archive would point at nothing.
 *    A `postedWithRevisionId` is held to the same: the comment and its
 *    revision were one transaction, so an archive with one has the other.
 * 4. `commentCount` and `activeCommentCount` are the comments it holds, and the
 *    ones among them still active.
 * 5. Where it has events, the latest says the page moved to the status it has.
 *    Every write that changes a status records an event in the same
 *    transaction — `statusSteps`, an edit naming a new status (`editSteps`) and
 *    a comment that closes or reopens (`commentSteps`) — and the only status a
 *    page is ever given without one is `active`, at its creation, before it has
 *    any. Two events can carry the same time when a second change landed in
 *    the millisecond of the first, and then their order is their random ids;
 *    so among the events sharing the latest time, one of them has to say it.
 * 6. A redaction is as the one write that makes it leaves it (#231):
 *    `redactedAt` and `redactedByActorId` together; a redacted revision a
 *    past one, its title and body empty; a redacted comment a comment,
 *    inactive, its body empty. Whether the version may carry one at all is
 *    the archive's question, not the page's (`verifyArchive`).
 * 7. A purged page (`purgedAt`, #231) is as a purge leaves it: deleted, its
 *    title empty, every revision redacted — the current one, its tombstone,
 *    included — and every comment. Its keywords are already held to its
 *    current body's, which is empty.
 */
export const pageProblems = (page: ArchivePage): string[] => {
  const shape = pageShapeProblems(page)
  if (shape.length > 0) return shape

  const problems: string[] = []
  if (page.type === 'issue' && page.issueNumber === undefined) problems.push('an issue with no issueNumber')

  // 6. Redactions.
  const paired = (label: string, record: { redactedAt?: string; redactedByActorId?: string }) => {
    if ((record.redactedAt === undefined) !== (record.redactedByActorId === undefined)) {
      problems.push(`${label} has one of redactedAt and redactedByActorId without the other`)
    }
  }
  // 7. A purge (#231): only of a deleted page, and everything it said empty.
  const purged = page.purgedAt !== undefined
  if (purged) {
    if (page.deletedAt === undefined) problems.push('it is purged, and only a deleted page can be')
    if (page.title !== '') problems.push('it is purged, and still has a title')
    for (const revision of page.revisions) {
      if (!isRedacted(revision)) problems.push(`it is purged, and revision ${revision.revisionId} is not redacted`)
    }
    for (const comment of page.comments) {
      if (comment.kind === 'comment' && !isRedacted(comment)) {
        problems.push(`it is purged, and comment ${comment.commentId} is not redacted`)
      }
    }
  }
  for (const revision of page.revisions) {
    const label = `revision ${revision.revisionId}`
    paired(label, revision)
    if (!isRedacted(revision)) continue
    if (revision.revisionId === page.currentRevisionId && !purged) {
      problems.push(`${label} is redacted, and it is the current revision: only a past one can be`)
    }
    if (revision.title !== '' || revision.content !== '') {
      problems.push(`${label} is redacted, and still has a title or a body`)
    }
  }
  for (const comment of page.comments) {
    const label = `${comment.kind === 'event' ? 'event' : 'comment'} ${comment.commentId}`
    paired(label, comment)
    if (!isRedacted(comment)) continue
    if (comment.kind !== 'comment') problems.push(`${label} is redacted, and only a comment can be`)
    else if (comment.status !== 'inactive') problems.push(`${label} is redacted, and is ${comment.status}, not inactive`)
    if (comment.body !== '') problems.push(`${label} is redacted, and still has a body`)
  }

  // 1. One closed chain.
  const byId = new Map<string, ArchiveRevision>()
  for (const revision of page.revisions) {
    if (byId.has(revision.revisionId)) problems.push(`revision ${revision.revisionId} appears twice`)
    byId.set(revision.revisionId, revision)
  }
  const current = byId.get(page.currentRevisionId)
  if (!current) {
    problems.push(`currentRevisionId ${String(page.currentRevisionId)} is not among its revisions`)
  } else {
    const onChain = new Set<string>()
    let cursor: string | undefined = page.currentRevisionId
    while (cursor) {
      if (onChain.has(cursor)) {
        problems.push(`the chain loops at revision ${cursor}`)
        break
      }
      const revision = byId.get(cursor)
      if (!revision) {
        problems.push(`the chain breaks: revision ${cursor} is named as a parent but is not in the archive`)
        break
      }
      onChain.add(cursor)
      cursor = revision.parentRevisionId
    }
    for (const revisionId of byId.keys()) {
      if (!onChain.has(revisionId)) problems.push(`revision ${revisionId} is not on the chain from currentRevisionId`)
    }
  }

  // 2. The keywords the current body declares.
  if (current) {
    const bytes = utf8ByteLength(current.content)
    if (bytes > MAX_PAGE_CONTENT_BYTES) {
      problems.push(`the current body is ${bytes} bytes, past the ${MAX_PAGE_CONTENT_BYTES} a page may have`)
    }
    const format = formatOf(current.format)
    const unfit = formatProblem(page.type as PageType, format)
    if (unfit !== undefined) problems.push(`the current body could not have been written: ${unfit}`)
    const declared = keywordsOf(current.content, format)
    const refusal = keywordRefusal(declared)
    if (refusal) problems.push(`the current body could not have been written: ${refusal}`)
    const carried = page.keywords.map((entry) => entry.keyword)
    if (carried.length !== declared.length || carried.some((keyword, at) => keyword !== declared[at])) {
      problems.push(
        `its keywords are [${carried.join(', ')}], and its current body declares [${declared.join(', ')}]`,
      )
    }
  }

  // 3, 4 and 5: the thread.
  const ids = new Set<string>()
  let comments = 0
  let active = 0
  const events: ArchiveComment[] = []
  for (const comment of page.comments) {
    if (ids.has(comment.commentId)) problems.push(`comment ${comment.commentId} appears twice`)
    ids.add(comment.commentId)
    if (comment.resolvedRevisionId !== undefined && !byId.has(comment.resolvedRevisionId)) {
      problems.push(
        `comment ${comment.commentId} names resolvedRevisionId ${comment.resolvedRevisionId}, which is not one of` +
          ' its revisions',
      )
    }
    if (comment.postedWithRevisionId !== undefined && !byId.has(comment.postedWithRevisionId)) {
      problems.push(
        `comment ${comment.commentId} names postedWithRevisionId ${comment.postedWithRevisionId}, which is not` +
          ' one of its revisions',
      )
    }
    if (comment.kind === 'comment') {
      comments += 1
      if (comment.status === 'active') active += 1
    }
    if (comment.kind === 'event') events.push(comment)
  }
  if (page.commentCount !== comments) {
    problems.push(`commentCount is ${String(page.commentCount)}; it holds ${comments} comments`)
  }
  if (page.activeCommentCount !== active) {
    problems.push(`activeCommentCount is ${String(page.activeCommentCount)}; ${active} of its comments are active`)
  }
  if (events.length > 0) {
    const latest = events.reduce((at, event) => (event.createdAt > at ? event.createdAt : at), '')
    const last = events.filter((event) => event.createdAt === latest)
    if (!last.some((event) => event.toStatus === page.status)) {
      problems.push(
        `its status is ${page.status}, and its latest status change moved it to ${last.map((event) => event.toStatus).join(' or ')}`,
      )
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// The names, against the pages
// ---------------------------------------------------------------------------

/** All the name check asks of a page. */
export type NameFacts = {
  pageId: string
  type: string
  title: string
  issueNumber?: number
  deleted: boolean
}

export type NameProblem = { name: string; problem: string }

/**
 * Every way the name rows and the pages disagree.
 *
 * Which names a set of pages calls for is fixed by the writers: a document that
 * is not deleted answers to `t:` and its normalised title, and a page that was
 * ever given an issue number keeps `n:` and that number for good — deleted or
 * not, document again or not (#118 §8-7). Nothing else has a row.
 *
 * An export reads one page at a time and the names at the end, and does not
 * stop the writers, so a rename or a delete landing between the two leaves the
 * archive saying two things. Neither is restorable — a title answering to the
 * wrong page is a link that goes somewhere else — so it is found here, the way
 * the old tree check found a cycle no single read had seen, and the answer is to
 * export again.
 */
export const nameProblems = (pages: readonly NameFacts[], names: readonly ArchiveName[]): NameProblem[] => {
  const problems: NameProblem[] = []
  const wanted = new Map<string, string>()
  const claim = (name: string, pageId: string) => {
    const other = wanted.get(name)
    if (other !== undefined && other !== pageId) {
      problems.push({ name, problem: `both page ${other} and page ${pageId} answer to it` })
      return
    }
    wanted.set(name, pageId)
  }
  for (const page of pages) {
    if (page.type === 'document' && !page.deleted) claim(documentName(normalizeName(page.title)), page.pageId)
    if (page.issueNumber !== undefined) claim(issueName(page.issueNumber), page.pageId)
  }

  const seen = new Set<string>()
  for (const row of names) {
    if (seen.has(row.name)) {
      problems.push({ name: row.name, problem: 'appears twice in names.json' })
      continue
    }
    seen.add(row.name)
    const owner = wanted.get(row.name)
    if (owner === undefined) {
      problems.push({ name: row.name, problem: `names page ${row.pageId}, and no page in the archive answers to it` })
    } else if (owner !== row.pageId) {
      problems.push({ name: row.name, problem: `names page ${row.pageId}, and page ${owner} answers to it` })
    }
  }
  for (const [name, pageId] of wanted) {
    if (!seen.has(name)) problems.push({ name, problem: `page ${pageId} answers to it, and names.json has no row` })
  }
  return problems.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * Everything wrong with the `Sequence` rows.
 *
 * Only the rows this format knows — `issue` and `seeds` — because a row of a
 * kind added later would otherwise ride through an archive nobody had decided
 * how to restore. The issue counter is at least the highest number any page
 * has, or the next issue created after an import would take a number already
 * answering to a page; it may be higher, because a draw whose page was never
 * written leaves a gap. `seeds` is when the seed pages were all in place, and
 * is what keeps the ones somebody deleted or renamed from coming back (#123 §4).
 */
export const sequenceProblems = (rows: readonly ArchiveSequence[], highestIssue: number): string[] => {
  const problems: string[] = []
  const seen = new Set<string>()
  let issue: number | undefined
  for (const row of rows) {
    if (!isRecord(row) || typeof row.name !== 'string') {
      problems.push('a row without a name')
      continue
    }
    if (seen.has(row.name)) problems.push(`${row.name} appears twice`)
    seen.add(row.name)
    if (!ARCHIVED_SEQUENCES.includes(row.name)) {
      problems.push(`${row.name} is not a sequence this format carries (${ARCHIVED_SEQUENCES.join(', ')})`)
      continue
    }
    if (row.name === ISSUE_SEQUENCE) {
      if (!isPositiveInteger(row.value)) problems.push(`issue has value ${String(row.value)}, not a whole number from 1`)
      else issue = row.value
    }
    if (row.name === SEED_SEQUENCE) {
      if (row.completedAt === undefined) problems.push('seeds has no completedAt')
      else if (!isIsoTime(row.completedAt)) {
        problems.push(`seeds has completedAt ${JSON.stringify(row.completedAt)}, not an ISO 8601 time`)
      }
    }
  }
  if (highestIssue > 0 && (issue === undefined || issue < highestIssue)) {
    problems.push(
      `the issue sequence is at ${issue === undefined ? 'nothing' : String(issue)}, below issue #${highestIssue}` +
        ' in the archive: the next issue would take a number already in use',
    )
  }
  return problems
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** Reads one file of the archive by its path, or answers `undefined` when there is no such file. */
export type ArchiveReader = (path: string) => Promise<Uint8Array | undefined>

/** One thing wrong, and where. `path` is the file the problem was found in or about. */
export type VerifyProblem = { path: string; problem: string }

export type VerifyResult = {
  ok: boolean
  problems: VerifyProblem[]
  manifest?: Manifest
  /**
   * What `files-not-carried.json` names, when it verified (#165). A sound
   * archive with a `ready` entry here (`isMissingFile`) is still `ok` — it is
   * exactly what the export said it was — and is **incomplete**: the caller
   * decides what that means. `export:verify` exits 3 for it unless told
   * `--accept-missing`; an import goes on and lists them.
   */
  notCarried: ArchiveFileNotCarried[]
}

/**
 * How a caller may have the verifier check a file's bytes.
 *
 * `sizeOf`, when given, answers the size of one file's bytes (`files/{fileId}`
 * in a version-3 archive) without reading them, or `undefined` when they are
 * not there; those files are then held to being present at the size the
 * manifest says, and their SHA-256 is left to whoever reads them later. The
 * import asks for this before it takes the hold, because twenty-five MiB a
 * file, hashed, is what would take one invocation past fifteen minutes; it
 * finds the sizes by listing the archive's `files/`, over as many invocations
 * as that takes, and answers `sizeOf` from what the listing found. It hashes
 * each file's bytes against the manifest as it writes them instead.
 * `pnpm export:verify` gives no `sizeOf`, and so hashes every byte.
 */
export type VerifyOptions = { sizeOf?: (path: string) => Promise<number | undefined> }

/**
 * A path an archive may contain.
 *
 * Relative, forward-slashed, no empty or dot segments. A manifest naming
 * `../../etc/passwd` is a manifest that would have `export:verify` read
 * whatever it liked off the disk of whoever ran it.
 */
const safePath = (path: string): boolean =>
  typeof path === 'string' &&
  path.length > 0 &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')

const parseJson = (data: Uint8Array): { ok: true; value: unknown } | { ok: false; error: string } => {
  try {
    return { ok: true, value: JSON.parse(Buffer.from(data).toString('utf8')) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The files that are read for their meaning, besides the pages, and kept until the end. */
const KEPT = new Set([WORKSPACE_PATH, AUDIT_PATH, NAMES_PATH, SEQUENCE_PATH])

/** The same, in an archive that carries files. */
const KEPT_WITH_FILES = new Set([...KEPT, FILES_PATH, FILES_NOT_CARRIED_PATH])

/**
 * Everything wrong with an archive, listed rather than stopped at.
 *
 * What a sound archive is, rule by rule:
 *
 * 1. `manifest.json` is there, parses, and is version 2 or 3. Version 1 is
 *    refused with the reason (`PRE_WIKI_REFUSAL`) rather than as merely
 *    unknown, and anything else as unknown.
 * 2. Every file the manifest lists is there, with the size and SHA-256 it says.
 *    That one rule is what catches a byte changed anywhere; everything below
 *    is about an archive whose files are intact and whose *meaning* is not.
 *    A file's bytes are held to their size alone when the caller asks for that
 *    (`VerifyOptions`), and only then.
 * 3. `workspace.json`, `audit.json`, `names.json` and `sequence.json` are
 *    listed, each page file holds the page its name says, and every record in
 *    them has each field an import reads, of the type it reads it as. The
 *    import runs this before it takes the hold, so a field it would trip over
 *    half-way through a page is a refusal that leaves nothing behind.
 * 4. Every page passes `pageProblems`: every field there and of its type, one
 *    closed chain, keywords that are its body's, every `resolvedRevisionId`
 *    one of its revisions, comment counts that are its comments, and a status
 *    its latest event agrees with, and redactions as the write that makes one
 *    leaves them — which only a version-5 archive may carry (#231).
 * 5. The names are exactly the ones the pages call for (`nameProblems`).
 * 6. The sequences are ones this format knows, and the issue counter is not
 *    below any issue number (`sequenceProblems`).
 * 7. The counts in the manifest are the counts of what is there.
 * 8. Version 3 only: `files.json` is listed, every row has the fields and
 *    rules a file is written under (`pageFileShapeProblems`), no `fileId`
 *    appears twice, every row's page is a page the archive carries, every
 *    row's bytes are listed at `files/{fileId}` at the size the row declares,
 *    and nothing is listed under `files/` that no row names. So is
 *    `files-not-carried.json` (`notCarriedShapeProblems`): no file in it twice
 *    or also in `files.json`, none with bytes listed, each on a page the
 *    archive carries. `counts.files`, `counts.filesNotCarried` and
 *    `counts.filesMissing` are there and are those rows; a version-2 manifest
 *    has none of them.
 *
 * Problems are collected rather than thrown, because the person reading the
 * answer is deciding whether to export again, and "the first thing wrong" does
 * not tell them how much is.
 *
 * A page file is checked as soon as it has been read and then let go of, and
 * only what the name check needs is kept: an archive is mostly page bodies, and
 * the import runs this inside a Lambda before it writes anything.
 */
export const verifyArchive = async (read: ArchiveReader, options: VerifyOptions = {}): Promise<VerifyResult> => {
  const problems: VerifyProblem[] = []
  const report = (path: string, problem: string) => problems.push({ path, problem })

  const manifestData = await read(MANIFEST_PATH)
  if (!manifestData) {
    report(MANIFEST_PATH, 'missing: an archive without its manifest is an export that did not finish')
    return { ok: false, problems, notCarried: [] }
  }
  const parsedManifest = parseJson(manifestData)
  if (!parsedManifest.ok || !isRecord(parsedManifest.value)) {
    report(MANIFEST_PATH, `not a JSON object${parsedManifest.ok ? '' : `: ${parsedManifest.error}`}`)
    return { ok: false, problems, notCarried: [] }
  }
  const manifest = parsedManifest.value as unknown as Manifest
  if (manifest.formatVersion === PRE_WIKI_FORMAT_VERSION) {
    report(MANIFEST_PATH, PRE_WIKI_REFUSAL)
    return { ok: false, problems, manifest, notCarried: [] }
  }
  if (!READABLE_FORMAT_VERSIONS.includes(manifest.formatVersion)) {
    report(
      MANIFEST_PATH,
      `formatVersion ${String(manifest.formatVersion)} is not one this reader knows` +
        ` (it reads ${READABLE_FORMAT_VERSIONS.join(' and ')})`,
    )
    return { ok: false, problems, manifest, notCarried: [] }
  }
  const withFiles = carriesFiles(manifest.formatVersion)
  const kept = withFiles ? KEPT_WITH_FILES : KEPT
  if (!Array.isArray(manifest.files)) {
    report(MANIFEST_PATH, 'files is not a list')
    return { ok: false, problems, manifest, notCarried: [] }
  }
  const header: string[] = []
  const fields = fieldsOf(manifest as unknown as Record<string, unknown>, '', header)
  fields.id('exportId')
  fields.time('exportedAt')
  fields.time('completedAt')
  for (const problem of header) report(MANIFEST_PATH, problem)

  const readJson = (path: string, data: Uint8Array): unknown => {
    const parsed = parseJson(data)
    if (!parsed.ok) {
      report(path, `not valid JSON: ${parsed.error}`)
      return undefined
    }
    return parsed.value
  }

  const listed = new Set<string>()
  const keptValues = new Map<string, unknown>()
  /** The size of every file's bytes that was found as the manifest says, by its path. */
  const bytes = new Map<string, number>()
  const facts: NameFacts[] = []
  const tally = { pages: 0, deletedPages: 0, revisions: 0, comments: 0, hiddenComments: 0, events: 0 }
  let highestIssue = 0

  for (const entry of manifest.files) {
    if (!isRecord(entry) || !safePath(String(entry.path))) {
      report(MANIFEST_PATH, `not a usable file entry: ${JSON.stringify(entry)}`)
      continue
    }
    const path = String(entry.path)
    if (path === MANIFEST_PATH) {
      report(MANIFEST_PATH, 'the manifest lists itself')
      continue
    }
    if (listed.has(path)) {
      report(path, 'listed more than once in the manifest')
      continue
    }
    listed.add(path)

    // 2, for a file's bytes the caller would rather not read: there, at its size.
    if (withFiles && options.sizeOf && isFileBytesPath(path)) {
      const size = await options.sizeOf(path)
      if (size === undefined) {
        report(path, 'listed in the manifest but not in the archive')
        continue
      }
      let sound = true
      if (typeof entry.size !== 'number' || size !== entry.size) {
        report(path, `size is ${size} bytes; the manifest says ${JSON.stringify(entry.size)}`)
        sound = false
      }
      if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
        report(path, `the manifest gives its sha256 as ${String(entry.sha256)}, which is not one`)
        sound = false
      }
      if (sound) bytes.set(path, size)
      continue
    }

    // 2. Every listed file, whole.
    const data = await read(path)
    if (!data) {
      report(path, 'listed in the manifest but not in the archive')
      continue
    }
    let sound = true
    if (typeof entry.size !== 'number' || data.length !== entry.size) {
      report(path, `size is ${data.length} bytes; the manifest says ${JSON.stringify(entry.size)}`)
      sound = false
    }
    const actual = sha256Hex(data)
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256) || actual !== entry.sha256) {
      report(path, `sha256 is ${actual}; the manifest says ${String(entry.sha256)}`)
      sound = false
    }
    if (!sound) continue

    if (kept.has(path)) {
      const value = readJson(path, data)
      if (value !== undefined) keptValues.set(path, value)
      continue
    }
    if (withFiles && isFileBytesPath(path)) {
      bytes.set(path, data.length)
      continue
    }

    const pageId = PAGE_FILE.exec(path)?.[1]
    if (pageId === undefined) continue
    // 3 and 4. One page, read, checked, and let go of.
    tally.pages += 1
    const value = readJson(path, data)
    if (value === undefined) continue
    if (!isRecord(value) || typeof value.pageId !== 'string') {
      report(path, 'not a page record')
      continue
    }
    if (value.pageId !== pageId) {
      report(path, `names page ${value.pageId}, which belongs at ${pagePath(value.pageId)}`)
      continue
    }
    const page = value as unknown as ArchivePage
    for (const problem of pageProblems(page)) report(path, problem)
    // An older reader would take a redacted record for an edit that blanked a
    // page, or a comment hidden with nothing in it (#231).
    if (
      !carriesRedactions(manifest.formatVersion) &&
      Array.isArray(page.revisions) &&
      Array.isArray(page.comments) &&
      pageHasRedaction(page)
    ) {
      report(path, `a redaction is there, and a version-${String(manifest.formatVersion)} archive carries none`)
    }
    // An older reader would take a purged page for a deleted one whose history was blanked by hand.
    if (!carriesRedactions(manifest.formatVersion) && page.purgedAt !== undefined) {
      report(path, `a purged page is there, and a version-${String(manifest.formatVersion)} archive carries none`)
    }
    if (page.deletedAt) tally.deletedPages += 1
    if (Array.isArray(page.revisions)) tally.revisions += page.revisions.length
    for (const comment of Array.isArray(page.comments) ? page.comments : []) {
      if (comment?.kind === 'comment') {
        tally.comments += 1
        if (comment.status === 'inactive') tally.hiddenComments += 1
      }
      if (comment?.kind === 'event') tally.events += 1
    }
    if (isPositiveInteger(page.issueNumber) && page.issueNumber > highestIssue) highestIssue = page.issueNumber
    facts.push({
      pageId,
      type: String(page.type),
      title: String(page.title),
      ...(isPositiveInteger(page.issueNumber) ? { issueNumber: page.issueNumber } : {}),
      deleted: Boolean(page.deletedAt),
    })
  }

  // 3. The files every archive has.
  for (const required of [WORKSPACE_PATH, AUDIT_PATH, NAMES_PATH, SEQUENCE_PATH]) {
    if (!listed.has(required)) report(required, 'not listed in the manifest')
  }
  if (keptValues.has(WORKSPACE_PATH)) {
    const workspace = keptValues.get(WORKSPACE_PATH)
    for (const problem of workspaceShapeProblems(workspace)) report(WORKSPACE_PATH, problem)
    for (const problem of seedLocaleProblems(manifest.formatVersion, workspace, keptValues.get(SEQUENCE_PATH))) {
      report(WORKSPACE_PATH, problem)
    }
  }
  const audit = keptValues.get(AUDIT_PATH)
  if (keptValues.has(AUDIT_PATH)) for (const problem of auditShapeProblems(audit)) report(AUDIT_PATH, problem)

  // 5. The names.
  const names = keptValues.get(NAMES_PATH)
  if (keptValues.has(NAMES_PATH)) {
    const shape = nameShapeProblems(names)
    if (shape.length > 0) {
      for (const problem of shape) report(NAMES_PATH, problem)
    } else {
      for (const { name, problem } of nameProblems(facts, names as ArchiveName[])) {
        report(NAMES_PATH, `${name}: ${problem}`)
      }
    }
  }

  // 6. The sequences.
  const sequences = keptValues.get(SEQUENCE_PATH)
  if (keptValues.has(SEQUENCE_PATH)) {
    if (!Array.isArray(sequences)) report(SEQUENCE_PATH, 'not a list')
    else for (const problem of sequenceProblems(sequences as ArchiveSequence[], highestIssue)) report(SEQUENCE_PATH, problem)
  }

  // 8. The files, against the pages and the bytes.
  let fileRows: unknown[] | undefined
  let notCarried: ArchiveFileNotCarried[] | undefined
  if (withFiles) {
    if (!listed.has(FILES_PATH)) report(FILES_PATH, 'not listed in the manifest')
    const value = keptValues.get(FILES_PATH)
    if (keptValues.has(FILES_PATH)) {
      const shape = pageFileShapeProblems(value)
      if (shape.length > 0) {
        for (const problem of shape) report(FILES_PATH, problem)
      } else {
        fileRows = value as unknown[]
        const pageIds = new Set(facts.map((page) => page.pageId))
        const named = new Set<string>()
        for (const row of value as ArchivePageFile[]) {
          if (named.has(row.fileId)) {
            report(FILES_PATH, `file ${row.fileId} appears twice`)
            continue
          }
          named.add(row.fileId)
          if (!pageIds.has(row.pageId)) {
            report(FILES_PATH, `file ${row.fileId} belongs to page ${row.pageId}, which the archive does not carry`)
          }
          const path = fileBytesPath(row.fileId)
          if (!listed.has(path)) {
            report(path, `file ${row.fileId} is in ${FILES_PATH}, and its bytes are not listed in the manifest`)
          } else if (bytes.has(path) && bytes.get(path) !== row.sizeBytes) {
            report(path, `size is ${bytes.get(path)} bytes; ${FILES_PATH} says file ${row.fileId} is ${row.sizeBytes}`)
          }
        }
        for (const path of listed) {
          const fileId = FILE_BYTES.exec(path)?.[1]
          if (fileId !== undefined && !named.has(fileId)) report(path, `listed in the manifest, and no row in ${FILES_PATH} names it`)
        }
      }
    }

    if (!listed.has(FILES_NOT_CARRIED_PATH)) report(FILES_NOT_CARRIED_PATH, 'not listed in the manifest')
    const gaps = keptValues.get(FILES_NOT_CARRIED_PATH)
    if (keptValues.has(FILES_NOT_CARRIED_PATH)) {
      const shape = notCarriedShapeProblems(gaps)
      if (shape.length > 0) {
        for (const problem of shape) report(FILES_NOT_CARRIED_PATH, problem)
      } else {
        notCarried = gaps as ArchiveFileNotCarried[]
        const pageIds = new Set(facts.map((page) => page.pageId))
        const carried = new Set((fileRows as ArchivePageFile[] | undefined)?.map((row) => row.fileId) ?? [])
        const named = new Set<string>()
        for (const entry of notCarried) {
          if (named.has(entry.fileId)) {
            report(FILES_NOT_CARRIED_PATH, `file ${entry.fileId} appears twice`)
            continue
          }
          named.add(entry.fileId)
          if (carried.has(entry.fileId)) {
            report(FILES_NOT_CARRIED_PATH, `file ${entry.fileId} is also in ${FILES_PATH}, as carried`)
          }
          if (listed.has(fileBytesPath(entry.fileId))) {
            report(FILES_NOT_CARRIED_PATH, `file ${entry.fileId} is said not to be carried, and its bytes are listed`)
          }
          if (!pageIds.has(entry.pageId)) {
            report(
              FILES_NOT_CARRIED_PATH,
              `file ${entry.fileId} belongs to page ${entry.pageId}, which the archive does not carry`,
            )
          }
        }
      }
    }
  }

  // 7. Counts that describe what is there.
  const counts = isRecord(manifest.counts) ? (manifest.counts as Record<string, unknown>) : undefined
  if (!counts) {
    report(MANIFEST_PATH, 'counts is missing')
  } else {
    const actual: Partial<ArchiveCounts> = {
      ...tally,
      names: Array.isArray(names) ? names.length : undefined,
      sequences: Array.isArray(sequences) ? sequences.length : undefined,
      auditEvents: Array.isArray(audit) ? audit.length : undefined,
      files: fileRows?.length,
      filesNotCarried: notCarried?.length,
      filesMissing: notCarried?.filter(isMissingFile).length,
    }
    if (withFiles) {
      for (const name of ['files', 'filesNotCarried', 'filesMissing']) {
        if (!isCount(counts[name])) report(MANIFEST_PATH, `counts.${name} is ${String(counts[name])}, not a whole number from 0`)
      }
    } else {
      for (const name of ['files', 'filesNotCarried', 'filesMissing']) {
        if (counts[name] !== undefined) {
          report(MANIFEST_PATH, `counts.${name} is there, and a version-${String(manifest.formatVersion)} archive carries no files`)
        }
      }
    }
    for (const [name, value] of Object.entries(actual)) {
      if (value === undefined) continue
      if (counts[name] !== value) {
        report(MANIFEST_PATH, `counts.${name} is ${String(counts[name])}; the archive holds ${value}`)
      }
    }
  }

  return { ok: problems.length === 0, problems, manifest, notCarried: notCarried ?? [] }
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Where a page's Markdown goes. By id, so a renamed page does not leave its old file behind. */
export const pageMarkdownPath = (pageId: string): string => `markdown/pages/${pageId}.md`

/**
 * A YAML scalar. A JSON string is a valid double-quoted YAML scalar, which
 * spares this from knowing which of YAML's many unquoted forms a title could
 * accidentally be read as.
 */
const yaml = (value: string): string => JSON.stringify(value)

/**
 * A page as a person would want to read it: frontmatter, then the current body.
 *
 * Only for a page that is still there; a deleted one's current body is its
 * tombstone, and what it was is in its JSON. Fields that do not apply are left
 * out rather than written empty.
 */
export const pageMarkdown = (page: ArchivePage, content: string, format?: string): string => {
  const lines = ['---', `title: ${yaml(page.title)}`, `type: ${yaml(page.type)}`, `status: ${yaml(page.status)}`]
  // Said only for a drawing (#339): the body that follows is then SVG, not Markdown.
  if (formatOf(format) === 'svg') lines.push(`format: ${yaml('svg')}`)
  if (page.issueNumber !== undefined) lines.push(`issueNumber: ${page.issueNumber}`)
  lines.push(
    `createdAt: ${yaml(page.createdAt)}`,
    `updatedAt: ${yaml(page.updatedAt)}`,
    `pageId: ${yaml(page.pageId)}`,
    '---',
    '',
  )
  return `${lines.join('\n')}\n${content}${content.endsWith('\n') || content === '' ? '' : '\n'}`
}

/** What the index needs to know about one page, and no more. */
export type MarkdownEntry = {
  pageId: string
  type: string
  status: string
  title: string
  issueNumber?: number
  deleted: boolean
}

const escapeLinkText = (text: string): string => text.replace(/([\\[\]])/g, '\\$1')

/**
 * `markdown/index.md`: every document that is still there by title, and every
 * issue that is by number, open ones first.
 *
 * Sorted, so the same workspace exported twice gives the same file.
 */
export const markdownIndex = (entries: readonly MarkdownEntry[]): string => {
  const live = entries.filter((entry) => !entry.deleted)
  const sortBy = <T>(items: T[], key: (item: T) => string) =>
    [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  const link = (entry: MarkdownEntry, text: string) => `- [${escapeLinkText(text)}](pages/${entry.pageId}.md)`

  const lines = ['# Workspace export', '', '## Documents', '']
  const documents = sortBy(
    live.filter((entry) => entry.type === 'document'),
    (entry) => `${entry.title} ${entry.pageId}`,
  )
  if (documents.length === 0) lines.push('(none)')
  for (const entry of documents) lines.push(link(entry, entry.title))
  lines.push('')

  for (const [heading, status] of [
    ['Open issues', 'active'],
    ['Closed issues', 'inactive'],
  ] as const) {
    lines.push(`## ${heading}`, '')
    const issues = live
      .filter((entry) => entry.type === 'issue' && entry.status === status)
      .sort((a, b) => (a.issueNumber ?? 0) - (b.issueNumber ?? 0))
    if (issues.length === 0) lines.push('(none)')
    for (const entry of issues) lines.push(link(entry, `#${entry.issueNumber ?? '?'} ${entry.title}`))
    lines.push('')
  }
  return lines.join('\n')
}
