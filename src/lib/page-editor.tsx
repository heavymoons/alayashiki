'use client'

import { createElement, useDeferredValue, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import type { PageFormat } from '../../amplify/shared/constants'
import { formatMoment } from './dates'
import type { DraftCheck, Fields, KeptDraft } from './edit'
import {
  insertBlock,
  linkableFiles,
  lostPlaceholders,
  planInsert,
  queueState,
  replaceLocalId,
  suggestFile,
  svgImageText,
  takesPaste,
  unlinkLocalId,
  type AttachedFile,
  type BlockPlan,
  type FileFailure,
  type FileQueue,
  type FileRejection,
} from './editor-files'
import { QueuedFilesProvider } from './file-view'
import type { MessageKey } from './i18n'
import { useLocale, useT } from './locale'
import { Markdown } from './markdown'
import type { BodyPlace } from './merge'
import { SvgImagePicker, type PickableFile } from './svg-image-picker'
import { SvgView } from './svg-view'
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
 *
 * An SVG page (#339) is edited as its source, with the drawing beside it as it
 * will be shown — there is no drawing tool. Pictures go in as `<image>`
 * elements: dropped or pasted, or chosen from those already attached here or
 * to another page.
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
  area,
  selectionAfter,
  format = 'markdown',
  onFormat,
}: {
  /** The body's box, when the screen needs to read where the caret is (#329). */
  area?: RefObject<HTMLTextAreaElement | null>
  /** Set by the screen before it replaces the body: the selection and scroll to put back after. */
  selectionAfter?: RefObject<BodyPlace | null>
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
  attached?: readonly (AttachedFile & PickableFile)[]
  /** What the body is written in (#339). */
  format?: PageFormat
  /** Offered only where the format is chosen: a new page. Elsewhere it is said, not changed. */
  onFormat?: (next: PageFormat) => void
}) => {
  const t = useT()
  const [previewing, setPreviewing] = useState(false)
  const bodyId = useId()
  useEffect(() => { void import('@github/markdown-toolbar-element') }, [])
  /** Whether the title has been edited here: an empty one is said only after (#155). */
  const [titleTouched, setTitleTouched] = useState(false)
  const titleSaid = titleMessage(check.titleIssue, titleTouched, draft.title, t)
  const ownBody = useRef<HTMLTextAreaElement>(null)
  const body = area ?? ownBody
  /** Where the caret goes once the body with the new placeholders is drawn. */
  const caretAfter = useRef<number | null>(null)
  /** What the last drop, paste or chosen picture refused, said until the next one. */
  const [refused, setRefused] = useState<{
    rejected: FileRejection[]
    /** Why nothing was put in, when that was not a file's own fault. */
    why: Exclude<BlockPlan['kind'], 'inserted'> | null
  } | null>(null)
  const { pending } = queueState(draft.content, files)
  const lost = lostPlaceholders(draft.content, files)
  const linkable = linkableFiles(attached)
  /** The file chosen for each lost placeholder, when it is not the one suggested. */
  const [chosen, setChosen] = useState<Record<string, string>>({})
  /** The drawing as it will be shown, a step behind the typing so a large one does not hold up the keys. */
  const drawnSource = useDeferredValue(draft.content)

  // The value is controlled, so the caret is put back after React has drawn
  // the new body — set before, it would be moved to the end by the update.
  useLayoutEffect(() => {
    const caret = caretAfter.current
    if (caret === null || !body.current) return
    caretAfter.current = null
    body.current.focus()
    body.current.setSelectionRange(caret, caret)
  })
  // The same for a body the screen replaced whole (#329): the selection and the
  // scroll it worked out for the new text, put back once that text is drawn.
  // The person accepted the change, so they can continue typing here.
  useLayoutEffect(() => {
    const place = selectionAfter?.current
    if (!place || !body.current) return
    selectionAfter.current = null
    body.current.focus({ preventScroll: true })
    body.current.setSelectionRange(place.start, place.end)
    body.current.scrollTop = place.scrollTop
  })

  /** Where the body's selection is: the end, before its box is there. */
  const selectionNow = () => {
    const end = draft.content.length
    return body.current ? { start: body.current.selectionStart, end: body.current.selectionEnd } : { start: end, end }
  }

  const take = (dropped: File[]) => {
    const plan = planInsert({
      content: draft.content,
      selection: selectionNow(),
      files: dropped,
      lost,
      format,
    })
    const why = plan.kind === 'inserted' || plan.kind === 'none' ? null : plan.kind
    setRefused(plan.rejected.length > 0 || why ? { rejected: plan.rejected, why } : null)
    if (plan.kind !== 'inserted') return
    caretAfter.current = plan.caret
    onAddFiles(plan.content, plan.queued)
  }

  const said = (key: MessageKey, values: Record<string, string>) =>
    Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, () => value), t(key))

  /** A picture already attached, put into the drawing at the caret on a line of its own (#339). */
  const insertImage = (fileId: string, name: string) => {
    const plan = insertBlock({
      content: draft.content,
      selection: selectionNow(),
      block: svgImageText(fileId, name),
      format: 'svg',
    })
    setRefused(plan.kind === 'inserted' ? null : { rejected: [], why: plan.kind })
    if (plan.kind !== 'inserted') return
    caretAfter.current = plan.caret
    onDraft({ ...draft, content: plan.content })
  }

  const bodyBox = (
    <textarea
      id={bodyId}
      ref={body}
      rows={18}
      value={draft.content}
      disabled={disabled}
      aria-label={t(format === 'svg' ? 'edit.svgSource' : 'edit.fieldBody')}
      spellCheck={format === 'svg' ? false : undefined}
      className={format === 'svg' ? 'svg-source' : undefined}
      onChange={(event) => onDraft({ ...draft, content: event.target.value })}
      onInput={(event) => {
        // The toolbar's fallback writes the value and dispatches a CustomEvent.
        if (event.nativeEvent instanceof CustomEvent) onDraft({ ...draft, content: event.currentTarget.value })
      }}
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
  )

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
            {/* A drawing is a document; an issue is Markdown (#339). */}
            <option value="issue" disabled={format === 'svg'}>
              issue
            </option>
          </select>
        </label>
        {onFormat ? (
          <label>
            {t('edit.fieldFormat')}
            <select
              value={format}
              disabled={disabled}
              onChange={(event) => onFormat(event.target.value === 'svg' ? 'svg' : 'markdown')}
            >
              <option value="markdown">{t('edit.formatMarkdown')}</option>
              <option value="svg" disabled={draft.type === 'issue'}>
                {t('edit.formatSvg')}
              </option>
            </select>
          </label>
        ) : null}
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

      {format === 'svg' && !onFormat ? (
        <p className="hint">{t('edit.formatFixed').replace('{format}', () => t('edit.formatSvg'))}</p>
      ) : null}
      {format === 'svg' && draft.type === 'issue' ? <p className="error">{t('edit.issueMarkdown')}</p> : null}

      {format === 'svg' ? (
        <>
          <p className="hint">{t('edit.svgHint')}</p>
          {/* The source and the drawing side by side on a wide window; one under the other on a phone. */}
          <div className="svg-editor">
            <div>
              <span>{t('edit.svgSource')}</span>
              {bodyBox}
            </div>
            <div>
              <span>{t('edit.svgPreview')}</span>
              <div className="detail svg-preview">
                <QueuedFilesProvider files={files}>
                  <SvgView source={drawnSource} showRemoved />
                </QueuedFilesProvider>
              </div>
            </div>
          </div>
          <SvgImagePicker attached={attached} disabled={disabled} onInsert={insertImage} />
        </>
      ) : (
      <>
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
        <>
        {createElement('markdown-toolbar', { for: bodyId, className: 'markdown-toolbar', 'aria-label': t('edit.formatting') },
          ([['header-2', 'edit.formatHeading'], ['bold', 'edit.formatBold'], ['italic', 'edit.formatItalic'],
            ['link', 'edit.formatLink'], ['unordered-list', 'edit.formatBullet'], ['ordered-list', 'edit.formatNumbered'],
            ['task-list', 'edit.formatTask']] as const).map(([command, label]) =>
            <button key={command} type="button" data-md-button={command} disabled={disabled}>{t(label)}</button>,
          ),
        )}
        {bodyBox}
        </>
      )}
      </>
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
            <li key={i}>
              {said(
                one.reason === 'empty' ? 'edit.fileEmpty' : one.reason === 'notImage' ? 'edit.fileNotImage' : 'edit.fileTooLarge',
                { name: one.name },
              )}
            </li>
          ))}
          {refused.why ? (
            <li>
              {t(
                refused.why === 'overLimit'
                  ? 'edit.filesOverLimit'
                  : refused.why === 'svgBroken'
                    ? 'edit.svgInsertBroken'
                    : 'edit.svgInsertPlace',
              )}
            </li>
          ) : null}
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

/**
 * A draft found when the screen opened, offered back (#271): restore it or
 * discard it. Said with it: where drafts are kept and until when, and —
 * before restoring, not only after — that files it links must be dropped
 * again, since a draft keeps text and not files.
 */
export const DraftOffer = ({
  hasFiles,
  onRestore,
  onDiscard,
}: {
  hasFiles: boolean
  onRestore: () => void
  onDiscard: () => void
}) => {
  const t = useT()
  return (
    <section className="detail">
      <p>{t('edit.draftFound')}</p>
      {hasFiles ? <p className="hint">{t('edit.draftFiles')}</p> : null}
      <p className="hint">{t('edit.draftWhere')}</p>
      <div className="row wrap">
        <button type="button" onClick={onRestore}>
          {t('edit.restore')}
        </button>
        <button type="button" onClick={onDiscard}>
          {t('edit.discard')}
        </button>
      </div>
    </section>
  )
}

/**
 * A draft this tab kept before #271, which names no member (#273 review):
 * said to be there without a word of what it holds, until the person says it
 * is theirs — and then offered like any other — or discards it.
 */
export const UnclaimedDraft = ({ onClaim, onDiscard }: { onClaim: () => void; onDiscard: () => void }) => {
  const t = useT()
  return (
    <section className="detail">
      <p>{t('edit.draftUnclaimed')}</p>
      <div className="row wrap">
        <button type="button" onClick={onClaim}>
          {t('edit.draftClaim')}
        </button>
        <button type="button" onClick={onDiscard}>
          {t('edit.discard')}
        </button>
      </div>
    </section>
  )
}

/**
 * The draft could not be kept — most likely the browser's storage is full —
 * with the member's other drafts in this browser listed to discard one by one
 * (#273 review). Nothing is dropped but what the person picks; the screen then
 * tries keeping this draft again.
 */
export const UnkeptDraft = ({
  others,
  onDiscard,
}: {
  others: readonly KeptDraft[]
  onDiscard: (key: string) => void
}) => {
  const t = useT()
  const locale = useLocale()
  return (
    <div className="unkept" role="alert">
      <p>{t('edit.draftNotKept')}</p>
      {others.length > 0 ? (
        <>
          <p>{t('edit.draftsOthers')}</p>
          <ul>
            {others.map((one) => (
              <li key={one.key}>
                {one.kind === 'page'
                  ? one.title
                  : t(one.type === 'issue' ? 'edit.draftNewIssue' : 'edit.draftNewDocument').replace(
                      '{title}',
                      () => one.title,
                    )}{' '}
                <span className="hint">{formatMoment(one.savedAt, locale)}</span>{' '}
                <button type="button" onClick={() => onDiscard(one.key)}>
                  {t('edit.discard')}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}
