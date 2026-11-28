/**
 * What the edit and new-page screens decide, without React or the network
 * (#129 §1b-3): what changed, whether it may be saved, what is sent, how a
 * conflict is worked through, and how a draft is kept across a back button.
 *
 * **Only the fields changed from the opened version are sent.** `writePage`
 * keeps a field it is not given at its latest value (`editPage` in
 * `functions/shared/pages.ts`), so sending a title nobody touched would put
 * back the one somebody else renamed away from in the meantime.
 *
 * **A conflict is worked through field by field, never merged.** What the
 * other side changed is kept unless this side changed the same field to
 * something else, and then the person chooses. The choice turns the draft into
 * one written over the latest version, and the same "send what changed" rule
 * does the rest.
 */
import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import { utf8ByteLength } from '../../amplify/shared/content'
import { normalizeName, titleIssue, titleProblem, type TitleIssue } from '../../amplify/shared/keys'

export const FIELDS = ['content', 'title', 'type', 'status'] as const
export type Field = (typeof FIELDS)[number]

export type PageType = 'document' | 'issue'
export type PageStatus = 'active' | 'inactive'

/** What the edit screen lets a person change. */
export type Fields = { content: string; title: string; type: PageType; status: PageStatus }

/**
 * A page as the server answered it, as fields. A type or status this screen
 * does not know is read as the default rather than refused, so the page can
 * still be edited; sending it back happens only if somebody changes it.
 */
export const fieldsOf = (page: { content: string; title: string; type: string; status: string }): Fields => ({
  content: page.content,
  title: page.title,
  type: page.type === 'issue' ? 'issue' : 'document',
  status: page.status === 'inactive' ? 'inactive' : 'active',
})

/** The fields `draft` differs from `opened` in, with the draft's values. */
export const changedFields = (opened: Fields, draft: Fields): Partial<Fields> => {
  const changed: Partial<Fields> = {}
  for (const field of FIELDS) {
    if (draft[field] !== opened[field]) Object.assign(changed, { [field]: draft[field] })
  }
  return changed
}

/** Home, which agents are told to read before writing (#216); kept short, warned past `MAX_HOME_BYTES`. */
const HOME = normalizeName('Home')
export const isHome = (fields: Pick<Fields, 'type' | 'title'>): boolean =>
  fields.type === 'document' && normalizeName(fields.title) === HOME

export type DraftCheck = {
  changed: Field[]
  contentBytes: number
  contentOver: boolean
  summaryBytes: number
  summaryOver: boolean
  /** The server's own reason, from the same `titleProblem` it applies. */
  titleProblem?: string
  /** The same reason as a kind, for the screen to say in the reader's language (#155). */
  titleIssue?: TitleIssue
  /** Home over what the instructions carry. A warning, not a reason to refuse. */
  homeOver: boolean
  home: boolean
  /** Whether there is anything a person would lose by leaving. */
  dirty: boolean
  canSave: boolean
}

/**
 * Whether a draft may be saved.
 *
 * Editing, it may when something changed and nothing is over a limit; a
 * summary alone is not a change — it is a comment, and the page screen posts
 * one of those without writing a revision nobody needs. Creating, it may when
 * the title is one the server would take: the page is new whatever its body.
 */
export const checkDraft = (args: {
  /** The version opened, or what a new page started with. */
  base: Fields
  draft: Fields
  summary: string
  creating: boolean
}): DraftCheck => {
  const { base, draft, summary, creating } = args
  const changed = FIELDS.filter((field) => draft[field] !== base[field])
  const contentBytes = utf8ByteLength(draft.content)
  const summaryBytes = utf8ByteLength(summary)
  const contentOver = contentBytes > MAX_PAGE_CONTENT_BYTES
  const summaryOver = summaryBytes > MAX_COMMENT_BYTES
  const problem = titleProblem(draft.type, draft.title)
  const issue = titleIssue(draft.type, draft.title)
  const home = isHome(draft) || isHome(base)
  const valid = !contentOver && !summaryOver && problem === undefined
  return {
    changed,
    contentBytes,
    contentOver,
    summaryBytes,
    summaryOver,
    ...(problem !== undefined ? { titleProblem: problem } : {}),
    ...(issue !== undefined ? { titleIssue: issue } : {}),
    home,
    homeOver: home && contentBytes > MAX_HOME_BYTES,
    dirty: changed.length > 0 || summary.trim() !== '',
    canSave: valid && (creating || changed.length > 0),
  }
}

/** Blank is no comment, as the server reads it; anything else is sent as typed. */
const commentOf = (summary: string): { comment?: string } =>
  summary.trim() === '' ? {} : { comment: summary }

export type EditArguments = {
  pageId: string
  expectedRevisionId: string
  comment?: string
  resolvesComments?: string[]
} & Partial<Fields>

/** What `writePage` is sent for an edit, or null when nothing changed. */
export const editArguments = (args: {
  pageId: string
  expectedRevisionId: string
  opened: Fields
  draft: Fields
  summary: string
  resolves: readonly string[]
}): EditArguments | null => {
  const changed = changedFields(args.opened, args.draft)
  if (Object.keys(changed).length === 0) return null
  return {
    pageId: args.pageId,
    expectedRevisionId: args.expectedRevisionId,
    ...changed,
    ...commentOf(args.summary),
    ...(args.resolves.length > 0 ? { resolvesComments: [...args.resolves] } : {}),
  }
}

/**
 * What `writePage` is sent to create a page. No `expectedRevisionId` is what
 * makes it a creation, and no status: a page starts active.
 */
export const createArguments = (
  draft: Pick<Fields, 'type' | 'title' | 'content'>,
  summary: string,
): { type: PageType; title: string; content: string; comment?: string } => ({
  type: draft.type,
  title: draft.title,
  content: draft.content,
  ...commentOf(summary),
})

// ---------------------------------------------------------------------------
// A conflict
// ---------------------------------------------------------------------------

/**
 * One field, as the opened version, the latest one and the draft have it.
 *
 * - `none`: nobody changed it.
 * - `theirs`: only the other side did. Not sent; their value stays.
 * - `mine`: only this side did. Sent.
 * - `same`: both did, to the same value. Nothing to choose.
 * - `both`: both did, differently. The person chooses before anything is sent.
 */
export type FieldConflict<F extends Field = Field> = {
  field: F
  opened: Fields[F]
  latest: Fields[F]
  mine: Fields[F]
  kind: 'none' | 'theirs' | 'mine' | 'same' | 'both'
}

export const conflictOf = (opened: Fields, latest: Fields, draft: Fields): FieldConflict[] =>
  FIELDS.map((field) => {
    const theirs = latest[field] !== opened[field]
    const mine = draft[field] !== opened[field]
    const kind: FieldConflict['kind'] =
      theirs && mine
        ? draft[field] === latest[field]
          ? 'same'
          : 'both'
        : theirs
          ? 'theirs'
          : mine
            ? 'mine'
            : 'none'
    return { field, opened: opened[field], latest: latest[field], mine: draft[field], kind } as FieldConflict
  })

/** For a field both sides changed: keep this side's value over theirs, or take theirs. */
export type Choice = 'mine' | 'theirs'

export type Rebased =
  | { ready: false; undecided: Field[] }
  /** `draft` is written over the latest version: sent against it, only what still differs goes. */
  | { ready: true; draft: Fields }

/**
 * The draft as it would be written over the latest version, once every field
 * both sides changed has a choice. Taking theirs for the body drops this side's
 * edit of it — there is no merging.
 */
export const rebase = (conflicts: readonly FieldConflict[], choices: Partial<Record<Field, Choice>>): Rebased => {
  const undecided = conflicts.filter((one) => one.kind === 'both' && !choices[one.field]).map((one) => one.field)
  if (undecided.length > 0) return { ready: false, undecided }
  const draft = {} as Fields
  for (const one of conflicts) {
    const keepMine = one.kind === 'mine' || one.kind === 'same' || (one.kind === 'both' && choices[one.field] === 'mine')
    Object.assign(draft, { [one.field]: keepMine ? one.mine : one.latest })
  }
  return { ready: true, draft }
}

// ---------------------------------------------------------------------------
// A draft kept across leaving
// ---------------------------------------------------------------------------

/**
 * Back and forward cannot be stopped in the App Router, so a draft is kept in
 * `sessionStorage` instead, and offered back when the screen opens again.
 *
 * Kept with it is the version it was written over — its id and its fields — so
 * a draft restored after somebody else wrote goes through the same field by
 * field conflict as a save that was refused.
 */
export type StoredDraft = {
  /** The revision the draft was written over. Null for a page not yet created. */
  openedRevisionId: string | null
  base: Fields
  draft: Fields
  summary: string
  resolves: string[]
  savedAt: string
}

const PREFIX = 'alayashiki:draft:'

/** An edit is kept under its page; a page not yet made, under what it was opened to make. */
export const draftKey = (target: { pageId: string } | { type: PageType; title: string }): string =>
  'pageId' in target
    ? `${PREFIX}page:${target.pageId}`
    : `${PREFIX}new:${target.type}:${target.title}`

/** Only the methods used, so a test can hand in a map. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const isFields = (value: unknown): value is Fields => {
  if (!value || typeof value !== 'object') return false
  const fields = value as Record<string, unknown>
  return (
    typeof fields.content === 'string' &&
    typeof fields.title === 'string' &&
    (fields.type === 'document' || fields.type === 'issue') &&
    (fields.status === 'active' || fields.status === 'inactive')
  )
}

/** A stored draft read back, or null when there is none or it is not one this screen wrote. */
export const decodeDraft = (raw: string | null): StoredDraft | null => {
  if (raw === null) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (cause) {
    console.error('a stored draft is not JSON', cause)
    return null
  }
  if (!value || typeof value !== 'object') return null
  const stored = value as Record<string, unknown>
  if (
    (stored.openedRevisionId !== null && typeof stored.openedRevisionId !== 'string') ||
    !isFields(stored.base) ||
    !isFields(stored.draft) ||
    typeof stored.summary !== 'string' ||
    !Array.isArray(stored.resolves) ||
    !stored.resolves.every((one) => typeof one === 'string') ||
    typeof stored.savedAt !== 'string'
  ) {
    return null
  }
  return stored as unknown as StoredDraft
}

/*
 * Storage can refuse: private windows, a full quota, a browser that turns it
 * off. A draft that cannot be kept is the old behaviour, not a broken screen,
 * so each of these logs and carries on — but keeping one answers whether it
 * did, because back and forward lose everything when it did not, and the
 * person typing is the one who has to know that.
 */

/** This tab's `sessionStorage`, when it can be reached at all. */
export const sessionDrafts = (): DraftStorage | undefined => {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch (cause) {
    console.error('sessionStorage is not reachable', cause)
    return undefined
  }
}

export const loadDraft = (storage: DraftStorage | undefined, key: string): StoredDraft | null => {
  try {
    return storage ? decodeDraft(storage.getItem(key)) : null
  } catch (cause) {
    console.error('reading a stored draft failed', cause)
    return null
  }
}

/** Whether the draft is now kept. No storage at all is not keeping it. */
export const storeDraft = (storage: DraftStorage | undefined, key: string, draft: StoredDraft): boolean => {
  if (!storage) return false
  try {
    storage.setItem(key, JSON.stringify(draft))
    return true
  } catch (cause) {
    console.error('keeping the draft failed', cause)
    return false
  }
}

export const dropDraft = (storage: DraftStorage | undefined, key: string): void => {
  try {
    storage?.removeItem(key)
  } catch (cause) {
    console.error('dropping the stored draft failed', cause)
  }
}

/**
 * Keeps a draft under a new key and only then drops the old one, so that a
 * write the storage refuses — full, or switched off — leaves the old copy
 * rather than none. Whether the new one is kept.
 */
export const moveDraft = (storage: DraftStorage | undefined, from: string, to: string, draft: StoredDraft): boolean => {
  if (!storeDraft(storage, to, draft)) return false
  dropDraft(storage, from)
  return true
}

/** Where the edit screen stands once a stored draft is taken back. */
export type Restored = {
  base: Fields
  baseRevisionId: string
  draft: Fields
  summary: string
  resolves: string[]
  /** Set when the page moved on since the draft was written: the conflict to work through. */
  conflict: FieldConflict[] | null
}

/**
 * A stored edit, against the version the server has now. Over the same one it
 * simply continues; over an older one it is a conflict, worked out from the
 * version it was written over — kept for exactly this — rather than from the
 * latest, which would make every change of theirs look like an undo of mine.
 *
 * **The same revision is not the same page.** Closing and reopening
 * (`setPageStatus`) changes the status without writing a revision, so a
 * draft written over an open issue that somebody has since closed still
 * names the latest revision. Taking the latest fields as the base there would
 * make the draft's untouched `active` look like a change of mine, and the
 * save would reopen the issue. So it continues only when every field is also
 * what it was written over; otherwise the change of theirs goes through the
 * conflict like any other.
 */
export const restoreDraft = (stored: StoredDraft, latest: { revisionId: string; fields: Fields }): Restored => {
  const unchanged =
    stored.openedRevisionId === latest.revisionId &&
    FIELDS.every((field) => latest.fields[field] === stored.base[field])
  return {
    base: stored.base,
    baseRevisionId: stored.openedRevisionId ?? latest.revisionId,
    draft: stored.draft,
    summary: stored.summary,
    resolves: stored.resolves,
    conflict: unchanged ? null : conflictOf(stored.base, latest.fields, stored.draft),
  }
}
