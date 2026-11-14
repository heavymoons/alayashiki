/**
 * The three steps of an upload from the browser (#163), and what each outcome
 * leaves the screen to do (#208).
 *
 * `requestFileUpload` writes the row and answers with a presigned `PUT`; the
 * bytes go straight to the bucket; `fileUrl` is asked once so the server sees
 * them and marks the file ready. The steps are passed in, so what follows from
 * each answer is tested without a browser, a bucket or a server.
 *
 * Where the line falls is the `PUT`. Before it succeeds, nothing is stored but
 * a row nobody will see as ready, and the screen says why it stopped. After
 * it, the bytes are in the bucket and the file is on the page as "not uploaded
 * yet" until something confirms them — so the page is read again to list it,
 * whether `fileUrl` answered, answered with errors, or never answered at all
 * because the connection went: a confirmation that failed is one that failed,
 * however it failed.
 */
import { unconfirmedNotice } from './file-links'

/** The headers the `PUT` was signed with, as `requestFileUpload` answers them. */
export type UploadHeaders = readonly ({ name: string; value: string } | null | undefined)[]

export type UploadSteps = {
  /** `requestFileUpload`: the row, and where to send the bytes. */
  request: () => Promise<{
    data?: { fileId: string; uploadUrl: string; uploadHeaders: UploadHeaders } | null
    errors?: readonly { message?: string | null }[] | null
  }>
  /** The `PUT` of the bytes; its status is all that is read of the answer. */
  put: (uploadUrl: string, uploadHeaders: UploadHeaders) => Promise<{ ok: boolean; status: number }>
  /** `fileUrl`, asked only so the server sees the bytes. */
  confirm: (fileId: string) => Promise<{ errors?: readonly { message?: string | null }[] | null }>
}

export type UploadOutcome =
  /** Stopped before the bytes were stored: say why, and read nothing again. */
  | { kind: 'stopped'; message: string }
  /** The bytes were sent: read the page again, and say this once it has been read (null: nothing to say). */
  | { kind: 'sent'; notice: string | null }

export const sendFile = async (
  steps: UploadSteps,
  words: { uploadFailed: string; unconfirmed: string },
): Promise<UploadOutcome> => {
  let requested: Awaited<ReturnType<UploadSteps['request']>>
  try {
    requested = await steps.request()
  } catch (cause) {
    console.error('requestFileUpload threw', cause)
    return { kind: 'stopped', message: cause instanceof Error ? cause.message : words.uploadFailed }
  }
  const { data, errors } = requested
  if (errors?.length || !data) {
    console.error('requestFileUpload failed', errors)
    return { kind: 'stopped', message: errors?.[0]?.message || 'requestFileUpload failed' }
  }

  let sent: { ok: boolean; status: number }
  try {
    sent = await steps.put(data.uploadUrl, data.uploadHeaders)
  } catch (cause) {
    console.error('file upload threw', { fileId: data.fileId, cause })
    return { kind: 'stopped', message: cause instanceof Error ? cause.message : words.uploadFailed }
  }
  if (!sent.ok) {
    // The status only: S3's error body can quote the request back.
    console.error('file upload failed', { fileId: data.fileId, status: sent.status })
    return { kind: 'stopped', message: `${words.uploadFailed} (${sent.status})` }
  }

  try {
    const seen = await steps.confirm(data.fileId)
    if (seen.errors?.length) console.error('fileUrl after upload failed', { fileId: data.fileId, errors: seen.errors })
    return { kind: 'sent', notice: unconfirmedNotice(words.unconfirmed, seen.errors) }
  } catch (cause) {
    // The bytes went; only hearing back that they had did not. `fileUrl` may
    // still have marked the file ready, so what the page reads next decides.
    console.error('fileUrl after upload threw', { fileId: data.fileId, cause })
    const message = cause instanceof Error && cause.message ? cause.message : 'fileUrl failed'
    return { kind: 'sent', notice: unconfirmedNotice(words.unconfirmed, [{ message }]) }
  }
}

/**
 * A callback that does nothing once the screen has moved on (#209 review).
 *
 * An upload can outlast the page it started on: begun on one page, with another
 * opened while `fileUrl` is still out, its answer would otherwise set the notice
 * on the page now shown, and read that one again. `current` is read when the
 * answer comes; `token` is what it was when the callback was made.
 */
export const onlyWhileCurrent = <A extends unknown[]>(
  current: () => number,
  token: number,
  then: (...args: A) => void,
): ((...args: A) => void) => (...args: A) => {
  if (current() === token) then(...args)
}

/**
 * What the page shows of its upload: whether one is out, and what the last
 * one left to say (null: nothing).
 *
 * It is the page's, not the files section's (#208, #209 review). Any read of
 * the page — the one after an upload, or one after a comment posted while a
 * file is going up — takes the section down and draws it anew, and whatever
 * the section held went with it: the reason it stopped, or that an upload was
 * out at all, which let a second one start beside the first.
 */
export type PageUpload = { busy: boolean; notice: string | null }

export const NO_UPLOAD: PageUpload = { busy: false, notice: null }

/**
 * Starts an upload on the page, and answers with what to call with its outcome
 * (#209 review). Starting drops the notice the one before left; the outcome
 * sets the next — the reason it stopped, or what to say once the page has been
 * read again to list the file. Both do nothing once another page is shown.
 */
export const uploadStarter =
  (current: () => number, token: number, page: { show: (upload: PageUpload) => void; reload: () => void }) =>
  (): ((outcome: UploadOutcome) => void) => {
    if (current() !== token) return () => {}
    page.show({ busy: true, notice: null })
    return onlyWhileCurrent(current, token, (outcome: UploadOutcome) => {
      page.show({ busy: false, notice: outcome.kind === 'sent' ? outcome.notice : outcome.message })
      if (outcome.kind === 'sent') page.reload()
    })
  }
