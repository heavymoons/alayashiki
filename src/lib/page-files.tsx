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
 *
 * An administrator is also offered "Purge" on each file (#231), in two steps:
 * the first says what it does and does not reach, the second sends
 * `purgePageFile`. Whatever the answer, the page is read again, so the list
 * says what the server now holds; a purge that stopped part-way says so, and
 * pressing it again finishes it. A purged file stays listed, with no name.
 */
import { useEffect, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/schema'
import { MAX_PAGE_FILE_BYTES } from '@/../amplify/shared/constants'
import { Byline } from './byline-view'
import { client } from './client'
import { formatMoment } from './dates'
import { appendFiles, browserUploadHeaders, fileLinkText, formatSize } from './file-links'
import { uploadName, type FileUpload } from './editor-files'
import { sendFile } from './file-upload'
import type { PageUpload, UploadOutcome, UploadSteps } from './file-upload'
import { openFile } from './file-view'
import { useLocale, useT } from './locale'

export type PageFile = NonNullable<Schema['PageFileSummary']['type']>

/** The three steps of uploading one file to a page, as `sendFile` takes them. */
export const uploadSteps = (pageId: string, file: File, name: string): UploadSteps => ({
  request: () =>
    client.mutations.requestFileUpload({
      pageId,
      name,
      ...(file.type ? { contentType: file.type } : {}),
      sizeBytes: file.size,
    }),
  put: (uploadUrl, uploadHeaders) =>
    fetch(uploadUrl, {
      method: 'PUT',
      headers: browserUploadHeaders(uploadHeaders),
      body: file,
    }),
  // Asked so the server sees the bytes and marks the file ready; the
  // URL in the answer is not wanted here and is dropped.
  confirm: (fileId) => client.queries.fileUrl({ fileId }),
})

/**
 * A file an editor queued (#268), uploaded to the page it is saved on: the id
 * it was stored as, or why it was not.
 *
 * `sendFile`'s line is the one that counts here too. Once the bytes are sent
 * the file is the page's, so its id goes into the body even when hearing back
 * from `fileUrl` failed — the file stays "not uploaded yet" until the next
 * `fileUrl` sees the bytes, and drawing the body asks for one. That is said,
 * as the page's own upload says it: `unconfirmed` is the notice.
 */
export const uploadQueuedFile = async (
  pageId: string,
  file: File,
  words: { uploadFailed: string; unconfirmed: string },
): Promise<FileUpload> => {
  const steps = uploadSteps(pageId, file, uploadName(file))
  let fileId: string | undefined
  const outcome = await sendFile(
    {
      ...steps,
      request: async () => {
        const requested = await steps.request()
        fileId = requested.data?.fileId
        return requested
      },
    },
    words,
  )
  if (outcome.kind === 'stopped') return { kind: 'failed', message: outcome.message }
  if (!fileId) return { kind: 'failed', message: words.uploadFailed }
  return outcome.notice ? { kind: 'uploaded', fileId, unconfirmed: outcome.notice } : { kind: 'uploaded', fileId }
}

export const PageFiles = ({
  pageId,
  files,
  filesCursor,
  upload: shown,
  onUploadStarted,
  canPurge,
  purgeNotice,
  onPurged,
  onPurging,
}: {
  pageId: string
  /** Null when the server could not read them. */
  files: readonly (PageFile | null | undefined)[] | null | undefined
  /** Where the rest of the files start, when `files` is not all of them. */
  filesCursor: string | null | undefined
  /**
   * Whether an upload is out, and what the last one left to say — kept by the
   * page, because any read of it takes this section down (#208, #209 review).
   */
  upload: PageUpload
  /**
   * Called when an upload starts, however it ends; what it returns is called
   * with the outcome, which the page shows and — once the bytes are sent —
   * reads itself again to list the file.
   */
  onUploadStarted: () => (outcome: UploadOutcome) => void
  /** Whether to offer an administrator's purge. The server decides again. */
  canPurge: boolean
  /**
   * What the last purge left to say, kept by the page for the reason the
   * upload's notice is: reading the page again takes this section down.
   */
  purgeNotice: string | null
  /**
   * Called after a purge was sent, whatever it answered, with what to say of
   * a failure — the page shows it, and reads itself again either way.
   */
  onPurged: (failure: string | null) => void
  /** Told when a purge goes out and when it has answered, so the page can hold its own writes meanwhile. */
  onPurging?: (purging: boolean) => void
}) => {
  const t = useT()
  const locale = useLocale()
  /** Not an upload's: a download, or reading more files. */
  const [error, setError] = useState<string | null>(null)
  /** Moved on after each upload, so the same file can be chosen again. */
  const [inputKey, setInputKey] = useState(0)
  /** The files read with a cursor, after those `readPage` opened the page with. */
  const [later, setLater] = useState<PageFile[]>([])
  const [cursor, setCursor] = useState<string | null>(filesCursor ?? null)
  /** Moved on whenever the list starts over; an answer read for an earlier one is dropped. */
  const generation = useRef(0)
  /** The cursor being read, if one is: a second press with it would read the same files again. */
  const inFlight = useRef<string | null>(null)
  /** The file whose purge is on its second step: the warning is on screen, and one more click sends it. */
  const [confirmingPurge, setConfirmingPurge] = useState<string | null>(null)
  /** A purge is out; nothing else is offered on the list until it answers. */
  const [purging, setPurging] = useState(false)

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
    const finished = onUploadStarted()
    try {
      if (file.size === 0) return finished({ kind: 'stopped', message: t('files.empty') })
      if (file.size > MAX_PAGE_FILE_BYTES) return finished({ kind: 'stopped', message: t('files.tooLarge') })
      const outcome = await sendFile(uploadSteps(pageId, file, file.name), {
        uploadFailed: t('files.uploadFailed'),
        unconfirmed: t('files.unconfirmed'),
      })
      // Handed to the page, whatever it was: a read of the page may have taken
      // this section down while the file was going up (#208, #209 review).
      finished(outcome)
    } catch (cause) {
      // sendFile answers every step's failure itself; this is anything else,
      // which would otherwise leave the page thinking an upload is still out.
      console.error('upload threw', cause)
      finished({ kind: 'stopped', message: cause instanceof Error ? cause.message : t('files.uploadFailed') })
    } finally {
      // So the same file can be chosen again, even one refused before sending.
      setInputKey((key) => key + 1)
    }
  }

  const download = async (fileId: string) => {
    setError(null)
    const reason = await openFile(fileId)
    if (reason) setError(reason)
  }

  /** Sends the purge, after the second click; the page is read again whether it worked or not. */
  const purge = async (fileId: string) => {
    setError(null)
    setPurging(true)
    onPurging?.(true)
    let failure: string | null = null
    try {
      const { data, errors } = await client.mutations.purgePageFile({ fileId })
      if (errors?.length || !data) {
        console.error('purging a file failed', errors)
        failure = `${t('files.purgeFailed')} ${errors?.[0]?.message ?? 'purgePageFile answered nothing'}`
      }
    } catch (cause) {
      console.error('purging a file threw', cause)
      failure = `${t('files.purgeFailed')} ${cause instanceof Error ? cause.message : 'purgePageFile failed'}`
    } finally {
      setPurging(false)
      setConfirmingPurge(null)
      onPurging?.(false)
      onPurged(failure)
    }
  }

  const listed = appendFiles(appendFiles<PageFile>([], files ?? []), later)

  return (
    <section className="files">
      <h2>{t('files.title')}</h2>
      {files === null || files === undefined ? <p className="error">{t('files.unreadable')}</p> : null}
      {files && listed.length === 0 ? <p className="hint">{t('files.none')}</p> : null}
      {listed.length > 0 ? (
        <ul className="notes">
          {listed.map((file) =>
            file.purgeState ? (
              // All that is kept of a purged file: that it was here, who added it, who purged it and when.
              <li key={file.fileId}>
                <div className="row wrap hint">
                  <span>{t('files.purgedName')}</span>
                  <span className="badge">
                    {t(file.purgeState === 'purged' ? 'files.purged' : 'files.purgeUnfinished')}
                  </span>
                  <time>{formatMoment(file.createdAt, locale)}</time>
                  <Byline actorId={file.createdByActorId} agent={file.createdByAgent} />
                  {file.purgedByActorId ? (
                    <>
                      <span>{t('files.purgedBy')}</span>
                      <Byline actorId={file.purgedByActorId} />
                    </>
                  ) : null}
                  {file.purgedAt ? <time>{formatMoment(file.purgedAt, locale)}</time> : null}
                  {canPurge && file.purgeState === 'purging' ? (
                    <button type="button" disabled={purging} onClick={() => void purge(file.fileId)}>
                      {t('files.purgeFinish')}
                    </button>
                  ) : null}
                </div>
              </li>
            ) : (
              <li key={file.fileId}>
                <div className="row wrap hint">
                  <button type="button" className="link" onClick={() => void download(file.fileId)}>
                    {file.name}
                  </button>
                  <span>{formatSize(file.sizeBytes)}</span>
                  {file.status === 'ready' ? null : <span className="badge">{t('files.pending')}</span>}
                  <time>{formatMoment(file.createdAt, locale)}</time>
                  <Byline actorId={file.createdByActorId} agent={file.createdByAgent} />
                  {canPurge && confirmingPurge !== file.fileId ? (
                    <button
                      type="button"
                      disabled={purging}
                      onClick={() => setConfirmingPurge(file.fileId)}
                    >
                      {t('files.purge')}
                    </button>
                  ) : null}
                </div>
                {canPurge && confirmingPurge === file.fileId ? (
                  <div className="row wrap">
                    <span className="warn">{t('files.purgeConfirm')}</span>
                    <button type="button" disabled={purging} onClick={() => void purge(file.fileId)}>
                      {t('files.purgeNow')}
                    </button>
                    <button type="button" disabled={purging} onClick={() => setConfirmingPurge(null)}>
                      {t('files.purgeCancel')}
                    </button>
                  </div>
                ) : null}
                {file.status === 'ready' ? null : <p className="hint">{t('files.pendingHint')}</p>}
                <p className="hint">
                  {t('files.linkText')} <code>{fileLinkText(file.name, file.fileId)}</code>
                </p>
              </li>
            ),
          )}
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
        {t(shown.busy ? 'files.uploading' : 'files.upload')}
        <input
          key={inputKey}
          type="file"
          disabled={shown.busy}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file && !shown.busy) void upload(file)
          }}
        />
      </label>
      <p className="hint">{t('files.hint')}</p>
      {shown.notice ? <p className="error">{shown.notice}</p> : null}
      {purgeNotice ? <p className="error">{purgeNotice}</p> : null}
      {error ? <p className="error">{error}</p> : null}
    </section>
  )
}
