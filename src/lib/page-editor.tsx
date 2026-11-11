'use client'

import { useState } from 'react'

import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import type { DraftCheck, Fields } from './edit'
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
 */
export const PageEditor = ({
  draft,
  onDraft,
  summary,
  onSummary,
  check,
  showStatus,
  disabled,
}: {
  draft: Fields
  onDraft: (next: Fields) => void
  summary: string
  onSummary: (next: string) => void
  check: DraftCheck
  /** A page is created active, so only an edit offers the status. */
  showStatus: boolean
  disabled?: boolean
}) => {
  const t = useT()
  const [previewing, setPreviewing] = useState(false)
  /** Whether the title has been edited here: an empty one is said only after (#155). */
  const [titleTouched, setTitleTouched] = useState(false)
  const titleSaid = titleMessage(check.titleIssue, titleTouched, draft.title, t)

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
          <Markdown text={draft.content} />
        </div>
      ) : (
        <textarea
          rows={18}
          value={draft.content}
          disabled={disabled}
          aria-label={t('edit.fieldBody')}
          onChange={(event) => onDraft({ ...draft, content: event.target.value })}
        />
      )}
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
