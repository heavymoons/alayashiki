'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/schema'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { DiffView } from '@/lib/diff-view'
import {
  attachQueued,
  lostPlaceholders,
  queueState,
  replaceLocalId,
  takeHandover,
  type FileFailure,
  type FileQueue,
} from '@/lib/editor-files'
import {
  checkDraft,
  conflictOf,
  draftKey,
  claimSessionDraft,
  hasUnsavedWork,
  drafts,
  dropDraft,
  dropOwnDraft,
  dropShownDraft,
  editArguments,
  fieldsOf,
  findDrafts,
  listDrafts,
  loadDraft,
  newerVersion,
  ownsDraft,
  planTakeIn,
  takeIn,
  rebase,
  restoreDraft,
  sessionDraftKey,
  sessionDrafts,
  storeDraft,
  thisTab,
  type Choice,
  type EditArguments,
  type Field,
  type FieldConflict,
  type Fields,
  type StoredDraft,
} from '@/lib/edit'
import type { MessageKey } from '@/lib/i18n'
import { GuardedLink, useLeaveGuard } from '@/lib/leave-guard'
import { useT } from '@/lib/locale'
import { Markdown } from '@/lib/markdown'
import { hasConflictMarkers, placeAfter, type BodyPlace } from '@/lib/merge'
import { DraftOffer, FileNotes, PageEditor, UnclaimedDraft, UnkeptDraft } from '@/lib/page-editor'
import { uploadQueuedFile } from '@/lib/page-files'
import { browserWatchEnvironment, startPageWatch } from '@/lib/page-watch'
import { historyHref, pageHref, refusalOf } from '@/lib/pages'
import { useDraftTabs } from '@/lib/use-draft-tabs'
import { useViewer } from '@/lib/viewer'

type View = NonNullable<Schema['readPage']['returnType']>
type Comment = NonNullable<Schema['PageComment']['type']>
type NotHidden = { commentSk: string; reason: string }

/** How many reads of a page's comments are made to list the ones an edit may hide. */
const COMMENT_PAGES = 10

/** Somebody saved first: the version they saved, and what each field came to. */
type Conflict = {
  latestRevisionId: string
  latest: Fields
  fields: FieldConflict[]
  choices: Partial<Record<Field, Choice>>
}

/** Where the screen's own state stands. One value, so a save and a restore replace it whole. */
type Editing = {
  base: Fields
  baseRevisionId: string
  draft: Fields
  summary: string
  resolves: string[]
  conflict: Conflict | null
}


const FIELD_LABEL: Record<Field, MessageKey> = {
  content: 'edit.fieldBody',
  title: 'edit.fieldTitle',
  type: 'edit.fieldType',
  status: 'edit.fieldStatus',
}

export default function EditScreen() {
  return (
    <Suspense fallback={null}>
      <EditBody />
    </Suspense>
  )
}

/**
 * One page, edited (#129 §1b).
 *
 * Its own route rather than a mode of `/page`: the read screen's generation
 * checks and comment paging stay out of the editor's state, and an edit can be
 * opened again by its URL — which is where signing in after a session ran out
 * returns to.
 */
const EditBody = () => {
  const viewer = useViewer()
  const t = useT()
  const router = useRouter()
  const params = useSearchParams()
  const pageId = params.get('id') ?? ''
  const memberId = viewer?.memberId ?? ''
  const key = useMemo(() => draftKey(memberId, { pageId }), [memberId, pageId])
  /** Where a tab kept this page's draft before #271, with no member named: claimed or discarded by hand. */
  const sessionKey = useMemo(() => sessionDraftKey({ pageId }), [pageId])

  const [view, setView] = useState<View | null>(null)
  const [failure, setFailure] = useState<{ code: string | null; detail: string } | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  /** A draft found in storage and not yet restored or discarded. Nothing is stored over it meanwhile. */
  const [offer, setOffer] = useState<StoredDraft | null>(null)
  /** Another tab is keeping this page's draft, so this one keeps nothing until it takes it back. */
  const { elsewhere, setElsewhere } = useDraftTabs(key, setOffer)
  /** This tab holds a draft from before #271 for this page, whose owner cannot be told: said, not shown. */
  const [unclaimed, setUnclaimed] = useState(false)
  /** That draft, once the person said it is theirs: offered like any other. */
  const [claimable, setClaimable] = useState<StoredDraft | null>(null)
  /** A claim refused because this page already has another draft or unkept changes. */
  const [claimOccupied, setClaimOccupied] = useState(false)
  /** Claimed, but its session copy could not be let go: dropped once the edit is saved. */
  const claimedSession = useRef(false)
  /** Moved on by discarding another draft to make room, so keeping this one is tried again. */
  const [freed, setFreed] = useState(0)
  const [comments, setComments] = useState<Comment[]>([])
  const [commentsPartial, setCommentsPartial] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  /** Saved, but some comments it named could not be hidden: shown before leaving. */
  const [notHidden, setNotHidden] = useState<NotHidden[] | null>(null)
  /** The last attempt to keep the draft failed: back and forward would lose it. */
  const [unkept, setUnkept] = useState(false)
  /** Moved on by "load again" after the first read failed, so the page is opened afresh. */
  const [loads, setLoads] = useState(0)
  /** Moved on by every page opened; an answer about an earlier one is dropped. */
  const opened = useRef(0)
  /** Files dropped into the body and not yet uploaded (#268), by the local id the body names them by. */
  const [queue, setQueue] = useState<FileQueue<File>>(new Map())
  /** The files the last save could not upload, and why: nothing was written. */
  const [fileFailures, setFileFailures] = useState<FileFailure[] | null>(null)
  /** Opened from a new page whose files did not all attach: said until a save gets them there. */
  const [afterCreate, setAfterCreate] = useState(false)
  /** Files that uploaded but were not confirmed (#269 review): said again once the edit is saved. */
  const [unconfirmed, setUnconfirmed] = useState<FileFailure[]>([])

  const check = editing
    ? checkDraft({ base: editing.base, draft: editing.draft, summary: editing.summary, creating: false })
    : null
  /** The queued files the body still links: what a save uploads, and work that leaving would lose. */
  const pending = editing ? queueState(editing.draft.content, queue).pending.length : 0
  // A body whose only change is files still to upload — a new page handed
  // over with every upload failed — is one Save has something to do for.
  // A link to a file nobody holds any more is resolved before anything is
  // saved: saved, it would be a file that never attached (#269 review).
  const lost = editing ? lostPlaceholders(editing.draft.content, queue).length : 0
  const canSave =
    check && lost === 0
      ? check.canSave ||
        (pending > 0 &&
          !check.contentOver &&
          !check.summaryOver &&
          check.titleProblem === undefined &&
          !check.unresolved)
      : false
  const release = useLeaveGuard((Boolean(check?.dirty) || pending > 0) && notHidden === null)

  /**
   * What a look at the page found while it was being edited (#329): the
   * latest version when it is not the one the screen works with, or that the
   * page is gone. Only said — see `newerVersion` — and laid out as a conflict
   * when the person asks to compare.
   */
  const [newer, setNewer] = useState<{ gone: false; view: View } | { gone: true } | null>(null)
  /** The two versions were too large to put together: said, and compared by hand instead. */
  const [tooLarge, setTooLarge] = useState(false)
  /** The body's box and where its selection goes after the body is replaced (`PageEditor`). */
  const area = useRef<HTMLTextAreaElement | null>(null)
  const selectionAfter = useRef<BodyPlace | null>(null)
  const watchPaused = useRef(true)
  const watchVersion = useRef(0)
  // Kept in a ref for the watch, which outlives the render it was started in.
  useEffect(() => {
    watchPaused.current = !editing || !view || busy || offer !== null || notHidden !== null
  })
  useEffect(() => {
    if (!viewer || pageId === '') return
    setNewer(null)
    return startPageWatch({
      environment: browserWatchEnvironment(),
      paused: () => watchPaused.current,
      check: async () => {
        const token = opened.current
        const version = watchVersion.current
        const { data, errors } = await client.queries.readPage({ pageId })
        // Another page was opened, or a save began, while this was out: its own answer says what happened.
        if (opened.current !== token || watchVersion.current !== version || watchPaused.current) return
        if (errors?.length || !data) {
          const { code } = refusalOf(errors?.[0]?.message ?? '')
          if (code === 'gone' || code === 'notFound') setNewer({ gone: true })
          else console.error('checking the page again failed', errors)
          return
        }
        setNewer((before) =>
          before && !before.gone && before.view.currentRevisionId === data.currentRevisionId
            ? before
            : { gone: false, view: data },
        )
      },
    })
  }, [viewer, pageId])

  useEffect(() => {
    if (!viewer || pageId === '') return
    const token = (opened.current += 1)
    const current = () => opened.current === token
    setView(null)
    setFailure(null)
    setEditing(null)
    setTooLarge(false)
    selectionAfter.current = null
    setOffer(null)
    setComments([])
    setCommentsPartial(false)
    setBusy(false)
    setError(null)
    setConfirmingDelete(false)
    setNotHidden(null)
    setQueue(new Map())
    setFileFailures(null)
    setAfterCreate(false)
    setUnconfirmed([])
    setUnclaimed(false)
    setClaimable(null)
    claimedSession.current = false

    void (async () => {
      let first: Awaited<ReturnType<typeof client.queries.readPage>>
      try {
        first = await client.queries.readPage({ pageId })
      } catch (cause) {
        // Amplify throws, rather than answering errors, when the network or the session fails.
        console.error('readPage threw', cause)
        if (current()) setFailure({ code: null, detail: cause instanceof Error ? cause.message : 'readPage failed' })
        return
      }
      const { data, errors } = first
      if (!current()) return
      if (errors?.length || !data) {
        const message = errors?.[0]?.message ?? 'readPage answered nothing'
        const refusal = refusalOf(message)
        if (refusal.code !== 'notFound' && refusal.code !== 'gone') console.error('readPage failed', errors)
        setFailure(refusal)
        return
      }
      const fields = fieldsOf(data)
      setView(data)
      // A new page whose files did not all attach (#268) continues here, with
      // its body and its files as the new-page screen left them. Taken only by
      // the read that is still current, so it is not spent by one dropped.
      const handed = takeHandover<File>(pageId)
      if (handed) {
        setQueue(handed.files)
        setFileFailures(handed.failures.length > 0 ? handed.failures : null)
        setUnconfirmed(handed.unconfirmed)
        setError(handed.error)
        setAfterCreate(true)
      }
      if (handed && data.currentRevisionId === handed.revisionId) {
        setEditing({
          base: fields,
          baseRevisionId: data.currentRevisionId,
          draft: { ...fields, content: handed.content },
          summary: '',
          resolves: [],
          conflict: null,
        })
      } else {
        // Somebody wrote in between: the draft kept beside the handover is
        // offered, and restoring it is the conflict any other draft would be.
        setEditing({
          base: fields,
          baseRevisionId: data.currentRevisionId,
          draft: fields,
          summary: '',
          resolves: [],
          conflict: null,
        })
        // A draft from before #271 names no member, so it is only said to be there (`findDrafts`).
        const found = findDrafts({ storage: drafts(), key }, { storage: sessionDrafts(), key: sessionKey })
        setOffer(found.offer)
        setUnclaimed(found.unclaimed)
      }

      // Every open comment, so that any of them can be marked as taken in.
      const open = data.activeComments.filter((comment): comment is Comment => Boolean(comment))
      let cursor = data.commentsCursor ?? null
      // The page is open by now, so a failure here leaves the list short, said
      // as partial, rather than taking the editor away.
      try {
        for (let read = 0; cursor && read < COMMENT_PAGES; read += 1) {
          const more = await client.queries.readPage({ pageId, commentsCursor: cursor })
          if (!current()) return
          if (more.errors?.length || !more.data) {
            console.error('reading more comments failed', more.errors)
            break
          }
          open.push(...more.data.activeComments.filter((comment): comment is Comment => Boolean(comment)))
          cursor = more.data.commentsCursor ?? null
        }
      } catch (cause) {
        console.error('reading more comments threw', cause)
        if (!current()) return
      }
      setComments(open)
      setCommentsPartial(Boolean(cursor))
    })()
  }, [viewer, memberId, pageId, key, sessionKey, loads])

  // The draft, kept as it is typed, so leaving loses nothing. Not while a
  // stored one is on offer: that would overwrite what is being offered. Not
  // while another tab keeps it either: that would overwrite what is being typed
  // there (`useDraftTabs`). A session copy from before #271 is not touched:
  // it is the person's to claim or discard.
  useEffect(() => {
    // Never under a key with no member in it: that one would be every member's.
    if (!editing || offer || notHidden || elsewhere || memberId === '') return
    const dirty =
      checkDraft({ base: editing.base, draft: editing.draft, summary: editing.summary, creating: false }).dirty ||
      queueState(editing.draft.content, queue).pending.length > 0
    if (!dirty) {
      dropOwnDraft(drafts(), key, thisTab())
      setUnkept(false)
      return
    }
    const kept = storeDraft(drafts(), key, {
      openedRevisionId: editing.baseRevisionId,
      base: editing.base,
      draft: editing.draft,
      summary: editing.summary,
      resolves: editing.resolves,
      savedAt: new Date().toISOString(),
      tabId: thisTab(),
    })
    setUnkept(!kept)
  }, [editing, offer, notHidden, elsewhere, memberId, key, queue, freed])

  /**
   * Saved or deleted: this tab's draft goes. Another tab's stays, and so does
   * a session copy nobody claimed — it was never shown, so nothing was chosen.
   */
  const forget = () => {
    dropOwnDraft(drafts(), key, thisTab())
    if (claimedSession.current) dropDraft(sessionDrafts(), sessionKey)
  }

  /** A stored draft taken into the editor, against the version on screen. */
  const apply = (stored: StoredDraft) => {
    if (!view) return
    const restored = restoreDraft(stored, { revisionId: view.currentRevisionId, fields: fieldsOf(view) })
    setEditing({
      base: restored.base,
      baseRevisionId: restored.baseRevisionId,
      draft: restored.draft,
      summary: restored.summary,
      resolves: restored.resolves,
      // A draft over an older version is the conflict a refused save would be.
      conflict: restored.conflict
        ? {
            latestRevisionId: view.currentRevisionId,
            latest: fieldsOf(view),
            fields: restored.conflict,
            choices: {},
          }
        : null,
    })
  }

  const restore = () => {
    if (!offer || !view) return
    apply(offer)
    setOffer(null)
    // Restoring makes it this tab's: kept from here on, by the effect above.
    setElsewhere(false)
  }

  /**
   * The person saw the draft and threw it away. Only that one goes — not one
   * another tab has written since, and not a session copy nobody claimed.
   */
  const discard = () => {
    if (!offer) return
    dropShownDraft(drafts(), key, offer, thisTab())
    setOffer(null)
    setElsewhere(!ownsDraft(loadDraft(drafts(), key), thisTab()))
  }

  /** "It's mine": the session draft is read and offered, still left where it is. */
  const showUnclaimed = () => {
    const stored = loadDraft(sessionDrafts(), sessionKey)
    setClaimable(stored)
    if (!stored) setUnclaimed(false)
  }

  /**
   * Restoring the claimed draft keeps it under this member's key, and lets the
   * session copy go only once that is written (`claimSessionDraft`). While
   * this page has another draft or unkept changes, nothing moves: both stay,
   * and the person is told to save or discard those first.
   */
  const restoreClaimed = () => {
    if (!view) return
    const claimed = claimSessionDraft(
      { storage: drafts(), key },
      { storage: sessionDrafts(), key: sessionKey },
      thisTab(),
      new Date(),
      hasUnsavedWork({ dirty: Boolean(check?.dirty), pendingFiles: pending, resolves: editing?.resolves ?? [] }),
    )
    if (claimed === 'occupied') {
      setClaimable(null)
      setClaimOccupied(true)
      return
    }
    setClaimOccupied(false)
    setClaimable(null)
    setUnclaimed(false)
    if (!claimed) return
    claimedSession.current = !claimed.kept
    apply(claimed.draft)
  }

  /** Only the session copy goes: the member's own draft, if any, is another one. */
  const discardUnclaimed = () => {
    setClaimOccupied(false)
    dropDraft(sessionDrafts(), sessionKey)
    setClaimable(null)
    setUnclaimed(false)
  }

  /** A draft the person picked to make room for this one: that key alone, then this one is kept again. */
  const discardOther = (other: string) => {
    dropDraft(drafts(), other)
    setFreed((count) => count + 1)
  }

  /**
   * Sends one edit. `base` and `draft` are what it was worked out from, so a
   * refusal can lay out the conflict against exactly those.
   */
  const send = async (args: EditArguments, base: Fields, draft: Fields, notes: readonly FileFailure[] = []) => {
    const token = opened.current
    const current = () => opened.current === token
    watchVersion.current += 1
    setNewer(null)
    setBusy(true)
    setError(null)
    try {
      const { data, errors } = await client.mutations.writePage(args)
      if (!current()) return
      if (errors?.length || !data) {
        const message = errors?.[0]?.message ?? 'writePage answered nothing'
        const refusal = refusalOf(message)
        if (refusal.code !== 'conflict') {
          console.error('writePage failed', errors)
          setError(message)
          return
        }
        // Somebody saved first. Their version is read, and the draft stays.
        const latest = await client.queries.readPage({ pageId })
        if (!current()) return
        if (latest.errors?.length || !latest.data) {
          console.error('reading the latest version after a conflict failed', latest.errors)
          setError(latest.errors?.[0]?.message ?? message)
          return
        }
        const theirs = fieldsOf(latest.data)
        setNewer(null)
        setView(latest.data)
        setEditing((before) =>
          before
            ? {
                ...before,
                base,
                draft,
                conflict: {
                  latestRevisionId: latest.data!.currentRevisionId,
                  latest: theirs,
                  fields: conflictOf(base, theirs, draft),
                  choices: {},
                },
              }
            : before,
        )
        return
      }
      // Saved. The question and the kept draft go first, so the way out asks nothing.
      release()
      forget()
      const failed = (data.commentsNotHidden ?? []).filter((one): one is NotHidden => Boolean(one))
      // Saved, with something to say first: the screen stays, with a link to the page.
      if (failed.length > 0 || notes.length > 0) {
        setNotHidden(failed)
        return
      }
      router.push(pageHref({ by: 'id', pageId }))
    } catch (cause) {
      console.error('writePage threw', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'writePage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  /** What is hidden with the save: only comments still listed, so nothing unseen is named. */
  const resolvesOf = (state: Editing) =>
    state.resolves.filter((sk) => comments.some((comment) => comment.commentSk === sk))

  /**
   * Uploads the files the body still links (#268), then sends the edit once
   * with their ids in it — or, when any did not upload, sends nothing.
   *
   * Each file that lands is swapped into the draft at once, so the kept draft
   * and the next attempt both have its id: Save again uploads only the ones
   * that failed. One that landed is the page's whether or not this edit is
   * ever saved, and the notice says so.
   */
  const submit = async (state: Editing) => {
    const token = opened.current
    const current = () => opened.current === token
    let draft = state.draft
    let notes = unconfirmed
    if (queueState(draft.content, queue).pending.length > 0) {
      setBusy(true)
      setError(null)
      setFileFailures(null)
      const attached = await attachQueued({
        content: draft.content,
        queue,
        upload: (file) =>
          uploadQueuedFile(pageId, file, { uploadFailed: t('files.uploadFailed'), unconfirmed: t('files.unconfirmed') }),
        onUploaded: (localId, fileId) => {
          if (!current()) return
          setEditing((before) =>
            before
              ? { ...before, draft: { ...before.draft, content: replaceLocalId(before.draft.content, localId, fileId) } }
              : before,
          )
          setQueue((before) => new Map([...before].filter(([id]) => id !== localId)))
        },
      })
      if (!current()) return
      setQueue(attached.queue)
      draft = { ...draft, content: attached.content }
      notes = [...notes, ...attached.unconfirmed]
      setUnconfirmed(notes)
      if (attached.failures.length > 0) {
        setFileFailures(attached.failures)
        setBusy(false)
        return
      }
      setAfterCreate(false)
    }
    const args = editArguments({
      pageId,
      expectedRevisionId: state.baseRevisionId,
      opened: state.base,
      draft,
      summary: state.summary,
      resolves: resolvesOf(state),
    })
    if (args) await send(args, state.base, draft, notes)
    else setBusy(false)
  }

  const save = (event: React.FormEvent) => {
    event.preventDefault()
    if (!editing || busy || !canSave || editing.conflict) return
    void submit(editing)
  }

  /**
   * The draft written over the latest version, as the choices say, and saved
   * against it. The screen moves onto the latest version first, so if this
   * conflicts too, the next conflict is worked out from there.
   */
  const saveAgainstLatest = () => {
    if (!editing?.conflict || busy) return
    const { conflict } = editing
    const rebased = rebase(conflict.fields, conflict.choices)
    // The same rule as Save: a link to a file nobody holds is resolved first.
    if (!rebased.ready || lostPlaceholders(rebased.draft.content, queue).length > 0) return
    if (hasConflictMarkers(rebased.draft.content)) return
    const next: Editing = {
      ...editing,
      base: conflict.latest,
      baseRevisionId: conflict.latestRevisionId,
      draft: rebased.draft,
      conflict: null,
    }
    setEditing(next)
    const valid = checkDraft({ base: next.base, draft: next.draft, summary: next.summary, creating: false })
    if (valid.canSave) void submit(next)
  }

  const remove = async () => {
    if (!editing || busy) return
    const token = opened.current
    const current = () => opened.current === token
    setBusy(true)
    setError(null)
    try {
      const { data, errors } = await client.mutations.deletePage({
        pageId,
        expectedRevisionId: editing.baseRevisionId,
      })
      if (!current()) return
      if (errors?.length || !data) {
        console.error('deletePage failed', errors)
        setError(errors?.[0]?.message ?? 'deletePage answered nothing')
        setConfirmingDelete(false)
        return
      }
      release()
      forget()
      // A deleted page is read through its history, by the id it kept.
      router.push(historyHref(pageId))
    } catch (cause) {
      console.error('deletePage threw', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'deletePage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <GuardedLink href="/">{t('common.back')}</GuardedLink>
      </main>
    )
  }

  if (pageId === '') {
    return (
      <Chrome title={t('edit.title')} wide>
        <p className="error">name the page: ?id=</p>
      </Chrome>
    )
  }

  if (failure) {
    return (
      <Chrome title={t('edit.title')} wide>
        {failure.code === 'gone' ? (
          <>
            <p>{t('page.gone')}</p>
            <GuardedLink href={historyHref(pageId)}>{t('page.openHistory')}</GuardedLink>
          </>
        ) : failure.code === 'notFound' ? (
          <p>{t('page.notFoundId')}</p>
        ) : (
          <>
            <p className="error">{failure.detail}</p>
            <button type="button" onClick={() => setLoads((count) => count + 1)}>
              {t('common.retry')}
            </button>
          </>
        )}
      </Chrome>
    )
  }

  if (!view || !editing || !check) {
    return (
      <Chrome title={t('edit.title')} wide>
        <p className="hint">{t('common.loading')}</p>
      </Chrome>
    )
  }

  if (notHidden) {
    return (
      <Chrome title={`${t('edit.title')}: ${editing.draft.title}`} wide>
        {notHidden.length > 0 ? (
          <>
            <p>{t('edit.notHidden')}</p>
            <ul className="notes">
              {notHidden.map((one) => (
                <li key={one.commentSk}>
                  <code>{one.commentSk}</code>
                  <p className="error">{one.reason}</p>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>{t('edit.saved')}</p>
        )}
        {unconfirmed.length > 0 ? <FileNotes lead={t('edit.filesUnconfirmed')} notes={unconfirmed} /> : null}
        <GuardedLink href={pageHref({ by: 'id', pageId })}>{t('edit.openPage')}</GuardedLink>
      </Chrome>
    )
  }

  const { conflict } = editing
  const rebased = conflict ? rebase(conflict.fields, conflict.choices) : null
  const leftToSend =
    conflict && rebased?.ready
      ? editArguments({
          pageId,
          expectedRevisionId: conflict.latestRevisionId,
          opened: conflict.latest,
          draft: rebased.draft,
          summary: editing.summary,
          resolves: [],
        })
      : null
  const newerKind =
    newer && !newer.gone
      ? newerVersion(
          { baseRevisionId: editing.baseRevisionId, conflictRevisionId: conflict?.latestRevisionId ?? null },
          newer.view.currentRevisionId,
        )
      : 'same'
  /**
   * The newer version laid out against the draft, as a refused save lays it
   * out (#329): the same conflict, worked through the same way. The draft is
   * not changed by this, and neither is the revision it is written over until
   * the person saves against the latest or moves onto it.
   */
  const compareWithLatest = () => {
    if (!newer || newer.gone || busy) return
    const latest = newer.view
    const theirs = fieldsOf(latest)
    setView(latest)
    setEditing((before) =>
      before
        ? {
            ...before,
            conflict: {
              latestRevisionId: latest.currentRevisionId,
              latest: theirs,
              fields: conflictOf(before.base, theirs, before.draft),
              choices: {},
            },
          }
        : before,
    )
  }
  /**
   * Asks to take a latest version into the draft (#329): works out what that
   * would do and asks before editing the draft. If the comparison is too
   * large, the two versions can still be compared by hand.
   */
  const askTakeIn = (source: { latest: Fields; latestRevisionId: string; view: View | null }) => {
    if (busy || check.unresolved) return
    const plan = planTakeIn(editing.base, editing.draft, source.latest)
    setTooLarge(plan.kind === 'tooLarge')
    if (plan.kind === 'tooLarge') {
      if (source.view) compareWithLatest()
      return
    }
    const message = plan.conflicts === 0
      ? t('edit.takeInConfirm')
      : t('edit.mergeMyselfConfirm').replace('{count}', () => String(plan.conflicts))
    if (!window.confirm(message)) return

    const taken = takeIn(editing.base, editing.draft, source.latest, plan.content)
    const box = area.current
    if (box) {
      selectionAfter.current = placeAfter(
        box.value,
        plan.content.replace(/\r\n?/g, '\n'),
        { start: box.selectionStart, end: box.selectionEnd, scrollTop: box.scrollTop },
        Number.parseFloat(getComputedStyle(box).lineHeight) || 20,
      )
    }
    const { latest, latestRevisionId } = source
    if (source.view) setView(source.view)
    setEditing((before) =>
      !before
        ? before
        : taken.kind === 'settled'
          ? { ...before, base: taken.base, baseRevisionId: latestRevisionId, draft: taken.draft, conflict: null }
          : {
              ...before,
              draft: taken.draft,
              // A title, type or status both changed is still chosen as it always was.
              conflict: { latestRevisionId, latest, fields: taken.fields, choices: taken.choices },
            },
    )
  }
  const update = (patch: Partial<Editing>) => setEditing((before) => (before ? { ...before, ...patch } : before))
  // Typing on while a conflict is up changes what "mine" is, so the conflict is
  // worked out again from the same two versions; the choices made stay.
  const updateDraft = (draft: Fields) =>
    setEditing((before) =>
      before
        ? {
            ...before,
            draft,
            conflict: before.conflict
              ? { ...before.conflict, fields: conflictOf(before.base, before.conflict.latest, draft) }
              : null,
          }
        : before,
    )

  return (
    <Chrome title={`${t('edit.title')}: ${view.title}`} wide>
      <div className="row wrap">
        <GuardedLink href={pageHref({ by: 'id', pageId })}>{t('history.toPage')}</GuardedLink>
        <GuardedLink href={historyHref(pageId)}>{t('page.history')}</GuardedLink>
      </div>

      {offer ? (
        <DraftOffer
          hasFiles={lostPlaceholders(offer.draft.content, queue).length > 0}
          onRestore={restore}
          onDiscard={discard}
        />
      ) : elsewhere ? (
        <section className="detail" role="status">
          <p>{t('edit.draftElsewhere')}</p>
          <button type="button" onClick={() => setElsewhere(false)}>
            {t('edit.draftTakeOver')}
          </button>
        </section>
      ) : null}

      {/* After the member's own draft is dealt with, so restoring one never lands on the other unseen. */}
      {offer ? null : claimable ? (
        <DraftOffer
          hasFiles={lostPlaceholders(claimable.draft.content, queue).length > 0}
          onRestore={restoreClaimed}
          onDiscard={discardUnclaimed}
        />
      ) : unclaimed ? (
        <>
          {claimOccupied ? (
            <p className="hint" role="status">
              {t('edit.draftClaimOccupied')}
            </p>
          ) : null}
          <UnclaimedDraft onClaim={showUnclaimed} onDiscard={discardUnclaimed} />
        </>
      ) : null}

      {/* Said, not acted on: the draft and the version it is saved against stay as they are (#329). */}
      {newer?.gone ? (
        <p className="hint" role="status">
          {t('edit.newerGone')}
        </p>
      ) : newerKind !== 'same' ? (
        <section className="detail" role="status">
          <p>{t(newerKind === 'newer' ? 'edit.newerVersion' : 'edit.newerAgain')}</p>
          <div className="row wrap">
            <button
              type="button"
              disabled={busy || check.unresolved}
              onClick={() =>
                newer && !newer.gone
                  ? askTakeIn({
                      latest: fieldsOf(newer.view),
                      latestRevisionId: newer.view.currentRevisionId,
                      view: newer.view,
                    })
                  : undefined
              }
            >
              {t('edit.takeInLatest')}
            </button>
            <button type="button" disabled={busy} onClick={compareWithLatest}>
              {t('edit.compareChanges')}
            </button>
          </div>
        </section>
      ) : null}

      {tooLarge ? (
        <p className="hint" role="status">
          {t('edit.takeInTooLarge')}
        </p>
      ) : null}

      {check.unresolved ? (
        <p className="error" role="status">
          {t('edit.unresolvedMarkers')}
        </p>
      ) : null}

      {conflict ? (
        <section className="detail conflict">
          <p>{t('edit.conflict')}</p>
          {conflict.fields
            .filter((one) => one.kind !== 'none')
            .map((one) => (
              <ConflictField
                key={one.field}
                conflict={one}
                choice={conflict.choices[one.field]}
                onChoose={(choice) =>
                  update({ conflict: { ...conflict, choices: { ...conflict.choices, [one.field]: choice } } })
                }
              />
            ))}
          {/* For a body both changed: their changes taken into the draft, instead of choosing one whole body. */}
          {conflict.fields.some((one) => one.field === 'content' && one.kind === 'both') ? (
            <div className="row wrap">
              <button
                type="button"
                disabled={busy || check.unresolved}
                onClick={() =>
                  askTakeIn({ latest: conflict.latest, latestRevisionId: conflict.latestRevisionId, view: null })
                }
              >
                {t('edit.takeInLatest')}
              </button>
            </div>
          ) : null}
          {rebased && !rebased.ready ? <p className="hint">{t('edit.chooseFirst')}</p> : null}
          {rebased?.ready && !leftToSend ? (
            <>
              <p className="hint">{t('edit.nothingLeft')}</p>
              <button
                type="button"
                onClick={() =>
                  update({
                    base: conflict.latest,
                    baseRevisionId: conflict.latestRevisionId,
                    draft: rebased.draft,
                    conflict: null,
                  })
                }
              >
                {t('edit.continueLatest')}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={
                busy ||
                !rebased?.ready ||
                lostPlaceholders(rebased.draft.content, queue).length > 0 ||
                // A body with a conflict still marked in it is not saved from here either (#329).
                hasConflictMarkers(rebased.draft.content) ||
                check.contentOver ||
                check.summaryOver ||
                check.titleProblem !== undefined
              }
              onClick={saveAgainstLatest}
            >
              {busy ? t('edit.saving') : t('edit.saveAgainst')}
            </button>
          )}
        </section>
      ) : null}

      <form onSubmit={save}>
        <PageEditor
          draft={editing.draft}
          onDraft={updateDraft}
          summary={editing.summary}
          onSummary={(summary) => update({ summary })}
          check={check}
          showStatus
          disabled={busy || Boolean(offer)}
          area={area}
          selectionAfter={selectionAfter}
          files={queue}
          // The format the page has (#339): kept by the save, which names none.
          format={view.format === 'svg' ? 'svg' : 'markdown'}
          attached={(view.files ?? []).filter((file): file is NonNullable<typeof file> => Boolean(file))}
          onAddFiles={(content, added) => {
            updateDraft({ ...editing.draft, content })
            setQueue((before) => new Map([...before, ...added]))
          }}
        />

        {comments.length > 0 ? (
          <fieldset className="notes">
            <legend>{t('edit.resolves')}</legend>
            {comments.map((comment) => (
              <label key={comment.commentSk} className="check">
                <input
                  type="checkbox"
                  disabled={busy || Boolean(offer)}
                  checked={editing.resolves.includes(comment.commentSk)}
                  onChange={(event) =>
                    update({
                      resolves: event.target.checked
                        ? [...editing.resolves, comment.commentSk]
                        : editing.resolves.filter((sk) => sk !== comment.commentSk),
                    })
                  }
                />
                <Markdown text={comment.body} />
              </label>
            ))}
            {commentsPartial ? <p className="hint">{t('edit.resolvesPartial')}</p> : null}
          </fieldset>
        ) : null}

        {check.changed.length === 0 && pending === 0 && !conflict ? (
          <p className="hint">{t('edit.nothingChanged')}</p>
        ) : null}
        {/* After a new page's handover the page was saved once, so "nothing was saved" would be untrue. */}
        {afterCreate ? <p className="error">{t('edit.filesAfterCreate')}</p> : null}
        {fileFailures ? (
          <FileNotes lead={afterCreate ? null : t('edit.filesNotSaved')} notes={fileFailures} />
        ) : null}
        {unconfirmed.length > 0 ? <FileNotes lead={t('edit.filesUnconfirmed')} notes={unconfirmed} /> : null}
        {error ? <p className="error">{error}</p> : null}
        {conflict ? null : (
          <button type="submit" disabled={busy || !canSave || Boolean(offer)}>
            {busy ? t('edit.saving') : t('common.save')}
          </button>
        )}
      </form>

      <section className="detail">
        {confirmingDelete ? (
          <>
            <p>{t('edit.deleteWarning')}</p>
            <div className="row wrap">
              <button type="button" disabled={busy} onClick={() => void remove()}>
                {t('edit.deleteReally')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
                {t('common.cancel')}
              </button>
            </div>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('edit.delete')}
          </button>
        )}
      </section>

      {/* Last in the screen, so it can stay at the bottom of the window while there is anything above it. */}
      {check.dirty && unkept ? (
        <UnkeptDraft others={listDrafts(drafts(), memberId).filter((one) => one.key !== key)} onDiscard={discardOther} />
      ) : null}
    </Chrome>
  )
}

const KIND_LABEL: Record<FieldConflict['kind'], MessageKey | null> = {
  none: null,
  theirs: 'edit.conflictTheirs',
  mine: 'edit.conflictMine',
  same: 'edit.conflictSame',
  both: 'edit.conflictBoth',
}

/**
 * One field of a conflict: what the other side changed it from and to, and,
 * when both changed it, this side's value and the choice between the two.
 */
const ConflictField = ({
  conflict,
  choice,
  onChoose,
}: {
  conflict: FieldConflict
  choice: Choice | undefined
  onChoose: (choice: Choice) => void
}) => {
  const t = useT()
  const label = KIND_LABEL[conflict.kind]
  const theirsChanged = conflict.kind === 'theirs' || conflict.kind === 'both' || conflict.kind === 'same'
  return (
    <div>
      <h3>{t(FIELD_LABEL[conflict.field])}</h3>
      {label ? <p className="hint">{t(label)}</p> : null}
      {theirsChanged ? (
        <>
          <p className="hint">{t('edit.theirs')}</p>
          {conflict.field === 'content' ? (
            <DiffView before={conflict.opened} after={conflict.latest} />
          ) : (
            <pre className="value">
              {conflict.opened} → {conflict.latest}
            </pre>
          )}
        </>
      ) : null}
      {conflict.kind === 'both' ? (
        <>
          <p className="hint">{t('edit.mine')}</p>
          {conflict.field === 'content' ? (
            <DiffView before={conflict.opened} after={conflict.mine} />
          ) : (
            <pre className="value">
              {conflict.opened} → {conflict.mine}
            </pre>
          )}
          <div className="row wrap">
            <button type="button" aria-pressed={choice === 'mine'} onClick={() => onChoose('mine')}>
              {t('edit.keepMine')}
            </button>
            <button type="button" aria-pressed={choice === 'theirs'} onClick={() => onChoose('theirs')}>
              {t('edit.takeTheirs')}
            </button>
          </div>
        </>
      ) : null}
    </div>
  )
}
