/**
 * What the edit and new-page screens decide, without React or the network
 * (#129 §1b-3): what changed, whether it may be saved, what is sent, how a
 * conflict is worked through, and how a draft is kept across leaving.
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
 * Back and forward cannot be stopped in the App Router, and a tab can be
 * closed or reloaded with nothing sent, so a draft is kept in the browser as
 * it is typed and offered back when the screen opens again.
 *
 * Kept with it is the version it was written over — its id and its fields — so
 * a draft restored after somebody else wrote goes through the same field by
 * field conflict as a save that was refused.
 *
 * Nothing else is in it: no token, no address, no file. What a member typed
 * into a page is what the page would hold once saved, and it stays in the
 * browser it was typed in until it is saved, discarded or pruned.
 */
export type StoredDraft = {
  /** The revision the draft was written over. Null for a page not yet created. */
  openedRevisionId: string | null
  base: Fields
  draft: Fields
  summary: string
  resolves: string[]
  savedAt: string
  /**
   * The tab that wrote it (`thisTab`), so another tab can tell it is not its
   * own (#271). Absent from drafts kept before there was more than one tab to
   * tell apart, and from those nobody claims.
   */
  tabId?: string
}

const PREFIX = 'alayashiki:draft:'

/**
 * Drafts kept in `localStorage` (#271), under the member who wrote them.
 *
 * **The workspace is the origin.** One deployment serves one workspace from
 * its own origin, and Web Storage is per origin, so nothing in the key needs
 * to say which workspace a draft is for — a second workspace in the same
 * browser is a second origin with a storage of its own.
 *
 * **The member is in the key.** Two members can share a browser, one signing
 * out and the other in, and `localStorage` outlives both sessions. The id is
 * the Cognito subject the server already resolved (`getViewer`): it is not a
 * secret and grants nothing, where an email or a token would put something
 * personal or usable in storage that any script on the origin reads.
 *
 * `v2`, because the draft's place changed: `sessionDraftKey` is where one was
 * kept before, and is read once to carry it over.
 */
const KEPT = `${PREFIX}v2:`

type DraftTarget = { pageId: string } | { type: PageType; title: string }

/** An edit is kept under its page; a page not yet made, under what it was opened to make. */
const targetPart = (target: DraftTarget): string =>
  'pageId' in target ? `page:${target.pageId}` : `new:${target.type}:${target.title}`

/** Where a member's draft for a page, or a page not yet made, is kept. */
export const draftKey = (memberId: string, target: DraftTarget): string => `${KEPT}${memberId}:${targetPart(target)}`

/**
 * Where a draft was kept in `sessionStorage` before #271: one tab's, with no
 * member in it, since a tab's storage was never shared with anybody else's
 * session. Only read, to carry what a tab still holds over to `draftKey`.
 */
export const sessionDraftKey = (target: DraftTarget): string => `${PREFIX}${targetPart(target)}`

/** Only the methods used, so a test can hand in a map. `key` and `length` are for pruning. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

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
    typeof stored.savedAt !== 'string' ||
    (stored.tabId !== undefined && typeof stored.tabId !== 'string')
  ) {
    return null
  }
  return stored as unknown as StoredDraft
}

/*
 * Storage can refuse: private windows, a full quota, a browser that turns it
 * off. A draft that cannot be kept is the old behaviour, not a broken screen,
 * so each of these logs and carries on — but keeping one answers whether it
 * did, because leaving loses everything when it did not, and the person
 * typing is the one who has to know that.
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

/** Decided once per document: which storage is chosen does not change while it is open. */
let chosen: { storage: DraftStorage | undefined } | undefined

/**
 * Where drafts are kept: `localStorage`, which outlives the tab (#271), or —
 * where a browser will not hand it over at all — this tab's `sessionStorage`,
 * which at least outlives a reload, as every draft did before.
 *
 * Reachable is all that is asked, not that a write goes through: a full quota
 * is the same storage refusing one write, said by `storeDraft` failing, and
 * falling back to another storage then would leave a draft where the next
 * load does not look for it.
 */
export const drafts = (): DraftStorage | undefined => {
  if (typeof window === 'undefined') return undefined
  if (chosen) return chosen.storage
  let storage: DraftStorage | undefined
  try {
    storage = window.localStorage ?? undefined
  } catch (cause) {
    console.error('localStorage is not reachable; drafts are kept only as long as the tab', cause)
  }
  chosen = { storage: storage ?? sessionDrafts() }
  return chosen.storage
}

let tab: string | undefined

/**
 * This tab, as the drafts it writes name it. Kept in this document's memory
 * rather than in `sessionStorage`: a tab the browser duplicates copies its
 * `sessionStorage`, and two tabs with one id could not tell each other apart.
 * A reload is a new id too, and that is harmless — the draft the old one wrote
 * is offered, and restoring it is what makes it this tab's.
 */
export const thisTab = (): string => (tab ??= crypto.randomUUID())

/**
 * Whether the draft stored under a key is this tab's to keep writing and to
 * drop (#271). Another tab writing the same page's draft is the one being
 * typed into now, and this tab writing over it — or dropping it because this
 * tab has nothing to keep — would throw that away without anybody choosing to.
 * Nothing stored, or a draft no tab claims, is anybody's.
 */
export const ownsDraft = (stored: StoredDraft | null, tabId: string): boolean =>
  stored === null || stored.tabId === undefined || stored.tabId === tabId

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
 * Drops the draft under a key only if it is this tab's (`ownsDraft`): what a
 * tab drops when it has nothing left to keep, or has saved, is its own draft,
 * not one another tab is still writing.
 */
export const dropOwnDraft = (storage: DraftStorage | undefined, key: string, tabId: string): void => {
  if (ownsDraft(loadDraft(storage, key), tabId)) dropDraft(storage, key)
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

/** One place a draft may be: a storage and the key in it. */
export type DraftPlace = { storage: DraftStorage | undefined; key: string }

const savedTime = (draft: StoredDraft): number => {
  const time = Date.parse(draft.savedAt)
  return Number.isNaN(time) ? -Infinity : time
}

/**
 * The draft a screen offers when it opens: the one kept under `draftKey`, or
 * one a tab still holds from before #271 under `sessionDraftKey`.
 *
 * A session copy alone is carried over the way `moveDraft` moves one: kept
 * under the new key first, and dropped only once that went through, so a
 * storage that refuses leaves the session copy offered rather than neither.
 *
 * **Both is not overwritten.** The newer by `savedAt` is offered and the other
 * stays where it is; the screen drops the session copy when the person
 * restores or discards (`dropDraft` on it), never before — the older one may
 * be the one that matters, and nothing has been chosen yet.
 */
export const findDraft = (kept: DraftPlace, session: DraftPlace): StoredDraft | null => {
  const current = loadDraft(kept.storage, kept.key)
  const old = loadDraft(session.storage, session.key)
  if (!old) return current
  if (current) return savedTime(old) > savedTime(current) ? old : current
  if (storeDraft(kept.storage, kept.key, old)) dropDraft(session.storage, session.key)
  return old
}

/** How long a draft nobody came back to is kept (#271). */
export const DRAFT_DAYS = 14

/**
 * The keys of a member's drafts last kept more than `DRAFT_DAYS` before
 * `now`. Only this member's: another member's drafts in the same browser are
 * theirs to come back to. Only what can be read as a draft with a time: a key
 * of this shape that is not one is left, rather than guessed at.
 */
export const staleDrafts = (
  entries: Iterable<readonly [string, string | null]>,
  memberId: string,
  now: number,
): string[] => {
  const mine = `${KEPT}${memberId}:`
  const oldest = now - DRAFT_DAYS * 24 * 60 * 60 * 1000
  const stale: string[] = []
  for (const [key, raw] of entries) {
    if (!key.startsWith(mine)) continue
    const draft = decodeDraft(raw)
    if (draft && savedTime(draft) !== -Infinity && savedTime(draft) < oldest) stale.push(key)
  }
  return stale
}

/**
 * Drops a member's drafts nobody came back to (`staleDrafts`), so a browser
 * does not hold every abandoned edit for good. Run when an editor opens;
 * failing is only logged — nothing is lost by a draft kept a while longer.
 */
export const pruneDrafts = (storage: DraftStorage | undefined, memberId: string, now: number): void => {
  if (!storage) return
  const entries: [string, string | null][] = []
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null && key.startsWith(KEPT)) entries.push([key, storage.getItem(key)])
    }
  } catch (cause) {
    console.error('listing stored drafts failed', cause)
    return
  }
  for (const key of staleDrafts(entries, memberId, now)) dropDraft(storage, key)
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
