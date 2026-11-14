'use client'

/**
 * A page's files (#163): the list `readPage` answered with, a download for
 * each, and an upload.
 *
 * An upload is three steps, all from the browser: `requestFileUpload` writes
 * the row and answers with a presigned `PUT`, the bytes go straight to the
 * bucket with the headers that were signed, and `fileUrl` is asked once so
 * the server sees the bytes and marks the file ready. The URLs are used and
 * dropped; none is kept in state or put in the page.
 *
 * `readPage` lists at most `PAGE_FILES_LISTED`; when there are more it
 * answers with `filesCursor`, and "more files" reads the next ones with it and
 * appends them. What was appended is dropped whenever the page is read again
 * or another one is opened, and an answer that arrives after that is dropped
 * too.
 */
import { useEffect, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/resource'
import { MAX_PAGE_FILE_BYTES } from '@/../amplify/shared/constants'
import { Byline } from './byline-view'
import { client } from './client'
import { formatMoment } from './dates'
import { appendFiles, browserUploadHeaders, fileLinkText, formatSize, unconfirmedNotice } from './file-links'
import { openFile } from './file-view'
import { useLocale, useT } from './locale'

export type PageFile = NonNullable<Schema['PageFileSummary']['type']>

export const PageFiles = ({
  pageId,
  files,
  filesCursor,
  notice,
  onChanged,
}: {
  pageId: string
  /** Null when the server could not read them. */
  files: readonly (PageFile | null | undefined)[] | null | undefined
  /** Where the rest of the files start, when `files` is not all of them. */
  filesCursor: string | null | undefined
  /** What the last upload left to say, kept by the page across the read that follows it (#208). */
  notice?: string | null
  /**
   * Called after an upload, so the page is read again and lists it — with what
   * to say once it has been, or null. The read takes this section down, so
   * nothing held here would survive it.
   */
  onChanged: (notice: string | null) => void
}) => {
  const t = useT()
  const locale = useLocale()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Set when another upload starts: the notice is about the one before. */
  const [noticeDropped, setNoticeDropped] = useState(false)
  /** Moved on after each upload, so the same file can be chosen again. */
  const [inputKey, setInputKey] = useState(0)
  /** The files read with a cursor, after those `readPage` opened the page with. */
  const [later, setLater] = useState<PageFile[]>([])
  const [cursor, setCursor] = useState<string | null>(filesCursor ?? null)
  /** Moved on whenever the list starts over; an answer read for an earlier one is dropped. */
  const generation = useRef(0)
  /** The cursor being read, if one is: a second press with it would read the same files again. */
  const inFlight = useRef<string | null>(null)

  // A new read of the page — after an upload, or another page opened — starts
  // the list over from what it answered with.
  useEffect(() => {
    generation.current += 1
    inFlight.current = null
    setLater([])
    setCursor(filesCursor ?? null)
  }, [pageId, files, filesCursor])

  const moreFiles = async () => {
    if (!cursor || inFlight.current === cursor) return
    const token = generation.current
    const current = () => generation.current === token
    inFlight.current = cursor
    setError(null)
    try {
      const { data, errors } = await client.queries.readPage({ pageId, filesCursor: cursor })
      if (!current()) return
      if (errors?.length || !data) {
        console.error('reading more files failed', errors)
        setError(errors?.[0]?.message ?? 'readPage failed')
        return
      }
      if (!data.files) {
        // The server logged why; the cursor is kept so pressing again retries.
        setError(t('files.unreadable'))
        return
      }
      const next = data.files
      setLater((before) => appendFiles(before, next))
      setCursor(data.filesCursor ?? null)
    } catch (cause) {
      console.error('reading more files threw', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) inFlight.current = null
    }
  }

  const upload = async (file: File) => {
    setError(null)
    setNoticeDropped(true)
    if (file.size === 0) return setError(t('files.empty'))
    if (file.size > MAX_PAGE_FILE_BYTES) return setError(t('files.tooLarge'))
    setBusy(true)
    try {
      const { data, errors } = await client.mutations.requestFileUpload({
        pageId,
        name: file.name,
        ...(file.type ? { contentType: file.type } : {}),
        sizeBytes: file.size,
      })
      if (errors?.length || !data) {
        console.error('requestFileUpload failed', errors)
        setError(errors?.[0]?.message ?? 'requestFileUpload failed')
        return
      }
      const sent = await fetch(data.uploadUrl, {
        method: 'PUT',
        headers: browserUploadHeaders(data.uploadHeaders),
        body: file,
      })
      if (!sent.ok) {
        // The status only: S3's error body can quote the request back.
        console.error('file upload failed', { fileId: data.fileId, status: sent.status })
        setError(`${t('files.uploadFailed')} (${sent.status})`)
        return
      }
      // Asked so the server sees the bytes and marks the file ready; the URL
      // in the answer is not wanted here and is dropped.
      const seen = await client.queries.fileUrl({ fileId: data.fileId })
      if (seen.errors?.length) {
        console.error('fileUrl after upload failed', { fileId: data.fileId, errors: seen.errors })
      }
      // Handed to the page and not set here: the read that follows takes this
      // section down, and an error held in it went with it (#208).
      onChanged(unconfirmedNotice(t('files.unconfirmed'), seen.errors))
    } catch (cause) {
      console.error('file upload threw', cause)
      setError(cause instanceof Error ? cause.message : t('files.uploadFailed'))
    } finally {
      setBusy(false)
      setInputKey((key) => key + 1)
    }
  }

  const download = async (fileId: string) => {
    setError(null)
    const reason = await openFile(fileId)
    if (reason) setError(reason)
  }

  const listed = appendFiles(appendFiles<PageFile>([], files ?? []), later)

  return (
    <section className="files">
      <h2>{t('files.title')}</h2>
      {files === null || files === undefined ? <p className="error">{t('files.unreadable')}</p> : null}
      {files && listed.length === 0 ? <p className="hint">{t('files.none')}</p> : null}
      {listed.length > 0 ? (
        <ul className="notes">
          {listed.map((file) => (
            <li key={file.fileId}>
              <div className="row wrap hint">
                <button type="button" className="link" onClick={() => void download(file.fileId)}>
                  {file.name}
                </button>
                <span>{formatSize(file.sizeBytes)}</span>
                {file.status === 'ready' ? null : <span className="badge">{t('files.pending')}</span>}
                <time>{formatMoment(file.createdAt, locale)}</time>
                <Byline actorId={file.createdByActorId} agent={file.createdByAgent} />
              </div>
              {file.status === 'ready' ? null : <p className="hint">{t('files.pendingHint')}</p>}
              <p className="hint">
                {t('files.linkText')} <code>{fileLinkText(file.name, file.fileId)}</code>
              </p>
            </li>
          ))}
        </ul>
      ) : null}
      {cursor ? (
        <p>
          <button type="button" onClick={() => void moreFiles()}>
            {t('files.more')}
          </button>
        </p>
      ) : null}
      <p className="hint">{t('files.inExport')}</p>
      <label>
        {t(busy ? 'files.uploading' : 'files.upload')}
        <input
          key={inputKey}
          type="file"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) void upload(file)
          }}
        />
      </label>
      <p className="hint">{t('files.hint')}</p>
      {notice && !noticeDropped ? <p className="error">{notice}</p> : null}
      {error ? <p className="error">{error}</p> : null}
    </section>
  )
}
