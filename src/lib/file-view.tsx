'use client'

/**
 * Page files on screen (#163): asking for a download URL when a file is
 * pressed, and the button a body's `[label](alayashiki-file:<id>)` becomes.
 *
 * **No URL is in the page before the press.** A download URL is a credential
 * that lives five minutes; one rendered into the DOM would be one more place
 * it could be copied from, and a dead link a moment later. So a file is a
 * button, the URL is asked for when it is pressed, and the browser is sent
 * straight to it — the bytes are served as an attachment, so the page stays.
 */
import { useState } from 'react'

import { useT } from './locale'

/**
 * Asks for a download URL and follows it. Answers why it could not, or
 * nothing when the download has started.
 *
 * The client is imported when a file is pressed rather than at the top: this
 * module is reached from the Markdown renderer, which is drawn — and tested —
 * where no API is configured.
 */
export const openFile = async (fileId: string): Promise<string | undefined> => {
  try {
    const { client } = await import('./client')
    const { data, errors } = await client.queries.fileUrl({ fileId })
    if (errors?.length || !data) {
      console.error('fileUrl failed', { fileId, errors })
      return errors?.[0]?.message ?? 'fileUrl answered nothing'
    }
    window.location.assign(data.url)
    return undefined
  } catch (cause) {
    console.error('fileUrl threw', { fileId, cause })
    return cause instanceof Error ? cause.message : 'fileUrl failed'
  }
}

/** A file named in a body: a button that downloads it, and says why when it cannot. */
export const FileLink = ({ fileId, label }: { fileId: string; label: string }) => {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <>
      <button
        type="button"
        className="link file"
        disabled={busy}
        title={t('files.download')}
        data-file-id={fileId}
        onClick={() => {
          setBusy(true)
          setFailed(null)
          void openFile(fileId).then((reason) => {
            setBusy(false)
            setFailed(reason ?? null)
          })
        }}
      >
        {label}
      </button>
      {failed ? <span className="error"> {failed}</span> : null}
    </>
  )
}
