'use client'

import { useLayoutEffect, useRef, useState } from 'react'

import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import type { DraftCheck, Fields } from './edit'
import {
  linkableFiles,
  lostPlaceholders,
  planInsert,
  queueState,
  replaceLocalId,
  suggestFile,
  takesPaste,
  unlinkLocalId,
  type AttachedFile,
  type FileFailure,
  type FileQueue,
  type FileRejection,
} from './editor-files'
import { QueuedFilesProvider } from './file-view'
import type { MessageKey } from './i18n'
import { useT } from './locale'
import { Markdown } from './markdown'
import { titleMessage } from './title-message'

/**
 * The fields of a page being written, shared by the edit and new-page screens.
 *
 * The body is edited or previewed, one at a time (#129 §1b-2 3): two columns
 * side by side leave neither readable at a phone's width. Counts are bytes, as
 * the server measures them, so a limit is met here before it is met as a
 * refusal.
 *
 * Files dropped or pasted into the body (#268) go in at the caret as
 * placeholders and are held here until the screen saves (`editor-files.ts`):
 * the screen keeps the queue, because its save is what uploads it.
 */
export const PageEditor = ({
  draft,
  onDraft,
  summary,
  onSummary,
  check,
  showStatus,
  disabled,
  files,
  onAddFiles,
  attached = [],
}: {
  draft: Fields
  onDraft: (next: Fields) => void
  summary: string
  onSummary: (next: string) => void
  check: DraftCheck
  /** A page is created active, so only an edit offers the status. */
  showStatus: boolean
  disabled?: boolean
  /** The files dropped into the body and not yet uploaded, by local id. */
  files: FileQueue<File>
  /** The body with the new files' placeholders in it, and the files to queue under their ids. */
  onAddFiles: (content: string, added: [string, File][]) => void
  /** The page's files, offered for a placeholder whose file this screen no longer holds. None for a new page. */
  attached?: readonly AttachedFile[]
}) => {
  const t = useT()
  const [previewing, setPreviewing] = useState(false)
  /** Whether the title has been edited here: an empty one is said only after (#155). */
  const [titleTouched, setTitleTouched] = useState(false)
  const titleSaid = titleMessage(check.titleIssue, titleTouched, draft.title, t)
  const body = useRef<HTMLTextAreaElement>(null)
  /** Where the caret goes once the body with the new placeholders is drawn. */
  const caretAfter = useRef<number | null>(null)
  /** What the last drop or paste of files refused, said until the next one. */
  const [refused, setRefused] = useState<{ rejected: FileRejection[]; overLimit: boolean } | null>(null)
  const { pending } = queueState(draft.content, files)
  const lost = lostPlaceholders(draft.content, files)
  const linkable = linkableFiles(attached)
  /** The file chosen for each lost placeholder, when it is not the one suggested. */
  const [chosen, setChosen] = useState<Record<string, string>>({})

  // The value is controlled, so the caret is put back after React has drawn
  // the new body — set before, it would be moved to the end by the update.
  useLayoutEffect(() => {
    const caret = caretAfter.current
    if (caret === null || !body.current) return
    caretAfter.current = null
    body.current.focus()
    body.current.setSelectionRange(caret, caret)
  })

  const take = (dropped: File[]) => {
    const area = body.current
    const end = draft.content.length
    const plan = planInsert({
      content: draft.content,
      selection: area ? { start: area.selectionStart, end: area.selectionEnd } : { start: end, end },
      files: dropped,
      lost,
    })
    setRefused(
      plan.rejected.length > 0 || plan.kind === 'overLimit'
        ? { rejected: plan.rejected, overLimit: plan.kind === 'overLimit' }
        : null,
    )
    if (plan.kind !== 'inserted') return
    caretAfter.current = plan.caret
    onAddFiles(plan.content, plan.queued)
  }

  const said = (key: MessageKey, values: Record<string, string>) =>
    Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, () => value), t(key))

  return (
    <>
      <label>
        {t('edit.fieldTitle')}
        <input
          value={draft.title}
          disabled={disabled}
          aria-invalid={titleSaid !== undefined}
          onChange={(event) => {
            setTitleTouched(true)
            onDraft({ ...draft, title: event.target.value })
          }}
        />
      </label>
      {titleSaid !== undefined ? <p className="error">{titleSaid}</p> : null}

      <div className="row wrap">
        <label>
          {t('edit.fieldType')}
          <select
            value={draft.type}
            disabled={disabled}
            onChange={(event) => onDraft({ ...draft, type: event.target.value === 'issue' ? 'issue' : 'document' })}
          >
            <option value="document">document</option>
            <option value="issue">issue</option>
          </select>
        </label>
        {showStatus ? (
          <label>
            {t('edit.fieldStatus')}
            <select
              value={draft.status}
              disabled={disabled}
              onChange={(event) =>
                onDraft({ ...draft, status: event.target.value === 'inactive' ? 'inactive' : 'active' })
              }
            >
              <option value="active">active</option>
              <option value="inactive">inactive</option>
            </select>
          </label>
        ) : null}
      </div>

      {/* The one edit that changes what every agent reads at the start of a session (#117 §6.1). */}
      {check.home ? <p className="hint">{t('edit.homeNote')}</p> : null}

      <div className="row wrap">
        <span>{t('edit.fieldBody')}</span>
        <button type="button" aria-pressed={!previewing} onClick={() => setPreviewing(false)}>
          {t('edit.edit')}
        </button>
        <button type="button" aria-pressed={previewing} onClick={() => setPreviewing(true)}>
          {t('edit.preview')}
        </button>
      </div>
      {previewing ? (
        <div className="detail">
          <QueuedFilesProvider files={files}>
            <Markdown text={draft.content} />
          </QueuedFilesProvider>
        </div>
      ) : (
        <textarea
          ref={body}
          rows={18}
          value={draft.content}
          disabled={disabled}
          aria-label={t('edit.fieldBody')}
          onChange={(event) => onDraft({ ...draft, content: event.target.value })}
          // Only a drag carrying files is taken over; dragged text drops as it always did.
          onDragOver={(event) => {
            if (!disabled && event.dataTransfer.types.includes('Files')) event.preventDefault()
          }}
          onDrop={(event) => {
            if (disabled || event.dataTransfer.files.length === 0) return
            event.preventDefault()
            take(Array.from(event.dataTransfer.files))
          }}
          onPaste={(event) => {
            if (disabled) return
            const pasted = Array.from(event.clipboardData.files)
            if (!takesPaste({ fileCount: pasted.length, text: event.clipboardData.getData('text/plain') })) return
            event.preventDefault()
            take(pasted)
          }}
        />
      )}
      <p className="hint">{t('edit.filesHint')}</p>
      {pending.length > 0 ? (
        <p className="hint">{said('edit.filesQueued', { count: String(pending.length) })}</p>
      ) : null}
      {lost.length > 0 ? (
        // A link to a file nobody holds would be saved as one that never
        // attached, so the screens wait until each is resolved (#269 review).
        <div className="error">
          <p>{t('edit.filesLost')}</p>
          <ul>
            {lost.map((one) => {
              const fileId = chosen[one.localId] ?? suggestFile(one.label, linkable)?.fileId ?? ''
              return (
                <li key={one.localId} className="row wrap">
                  <span>{one.label}</span>
                  {linkable.length > 0 ? (
                    <>
                      <select
                        value={fileId}
                        disabled={disabled}
                        aria-label={t('edit.lostChoose')}
                        onChange={(event) => setChosen({ ...chosen, [one.localId]: event.target.value })}
                      >
                        <option value="">{t('edit.lostChoose')}</option>
                        {linkable.map((file) => (
                          <option key={file.fileId} value={file.fileId}>
                            {file.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={disabled || fileId === ''}
                        onClick={() => onDraft({ ...draft, content: replaceLocalId(draft.content, one.localId, fileId) })}
                      >
                        {t('edit.lostLink')}
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onDraft({ ...draft, content: unlinkLocalId(draft.content, one.localId) })}
                  >
                    {t('edit.lostRemove')}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {refused ? (
        <ul className="error">
          {refused.rejected.map((one, i) => (
            <li key={i}>{said(one.reason === 'empty' ? 'edit.fileEmpty' : 'edit.fileTooLarge', { name: one.name })}</li>
          ))}
          {refused.overLimit ? <li>{t('edit.filesOverLimit')}</li> : null}
        </ul>
      ) : null}
      <p className="hint">
        <span className={check.contentOver ? 'count over' : 'count'}>
          {check.contentBytes} / {MAX_PAGE_CONTENT_BYTES} {t('edit.bytes')}
        </span>
        {check.home ? (
          <>
            {' · '}
            <span className={check.homeOver ? 'count over' : 'count'}>
              {check.contentBytes} / {MAX_HOME_BYTES} {t('edit.bytes')} (Home)
            </span>
          </>
        ) : null}
      </p>
      {check.contentOver ? <p className="error">{t('edit.overLimit')}</p> : null}
      {check.homeOver ? <p className="hint warn">{t('edit.homeOver')}</p> : null}

      <label>
        {t('edit.summary')}
        <textarea
          rows={3}
          value={summary}
          disabled={disabled}
          onChange={(event) => onSummary(event.target.value)}
        />
      </label>
      <p className="hint">
        <span className={check.summaryOver ? 'count over' : 'count'}>
          {check.summaryBytes} / {MAX_COMMENT_BYTES} {t('edit.bytes')}
        </span>
      </p>
      {check.summaryOver ? <p className="error">{t('edit.overLimit')}</p> : null}
    </>
  )
}

/** Files named with what is to be said of each: why an upload failed, or that it was not confirmed. */
export const FileNotes = ({ lead, notes }: { lead: string | null; notes: readonly FileFailure[] }) => {
  const t = useT()
  return (
    <div className="error">
      {lead ? <p>{lead}</p> : null}
      <ul>
        {notes.map((one) => (
          <li key={one.localId}>
            {t('edit.fileUploadFailed')
              .replace('{name}', () => one.name)
              .replace('{reason}', () => one.message)}
          </li>
        ))}
      </ul>
    </div>
  )
}
