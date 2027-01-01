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
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'

import type { FileQueue } from './editor-files'
import { isInlineImageType } from './file-links'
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

/**
 * A picture a body shows (#268): `![alt](alayashiki-file:<id>)`.
 *
 * **The URL never reaches the page.** `fileUrl` is asked when the picture is
 * drawn — a member check, and a URL for five minutes — and the bytes are
 * fetched with it and drawn from a `blob:` URL that lives only as long as the
 * picture does. A signed URL in an `<img src>` would sit in the DOM to be
 * copied, and stop working while the page is still open; a `blob:` URL is
 * this document's own and names nothing anybody else can fetch.
 *
 * **Only a raster type is drawn.** The type is the one the server holds, as
 * the uploader declared it, and the blob is made with that type rather than
 * whatever the response said. Anything not on `INLINE_IMAGE_TYPES` — an SVG,
 * a PDF someone wrote `![…]` for — and any failure at all, a file gone, purged
 * or not yet uploaded, falls back to the file's ordinary button, which
 * downloads it and says why when it cannot. While it loads, the alt text is
 * what is shown.
 *
 * The fetch sends no credentials: the URL is the whole of the authority, and
 * the bucket's CORS answers any origin for a `GET`.
 */
export const FileImage = ({ fileId, alt }: { fileId: string; alt: string }) => {
  const [shown, setShown] = useState<{ kind: 'loading' } | { kind: 'image'; src: string } | { kind: 'link' }>({
    kind: 'loading',
  })

  useEffect(() => {
    let live = true
    let src: string | null = null
    setShown({ kind: 'loading' })
    void (async () => {
      try {
        const { client } = await import('./client')
        const { data, errors } = await client.queries.fileUrl({ fileId })
        if (!live) return
        if (errors?.length || !data) {
          console.error('fileUrl for a picture failed', { fileId, errors })
          setShown({ kind: 'link' })
          return
        }
        if (!isInlineImageType(data.contentType)) {
          setShown({ kind: 'link' })
          return
        }
        const response = await fetch(data.url, { credentials: 'omit', referrerPolicy: 'no-referrer' })
        if (!response.ok) {
          // The status only: S3's error body can quote the request back.
          console.error('fetching a picture failed', { fileId, status: response.status })
          if (live) setShown({ kind: 'link' })
          return
        }
        const blob = new Blob([await response.arrayBuffer()], { type: data.contentType.trim().toLowerCase() })
        if (!live) return
        src = URL.createObjectURL(blob)
        setShown({ kind: 'image', src })
      } catch (cause) {
        console.error('drawing a picture threw', { fileId, cause })
        if (live) setShown({ kind: 'link' })
      }
    })()
    return () => {
      live = false
      if (src) URL.revokeObjectURL(src)
    }
  }, [fileId])

  if (shown.kind === 'image') return <img className="file-image" src={shown.src} alt={alt} decoding="async" />
  if (shown.kind === 'link') return <FileLink fileId={fileId} label={alt} />
  return <span className="file-image loading">{alt}</span>
}

/**
 * The files the editor holds and has not uploaded (#268), for its preview to
 * draw them from. Null everywhere else — a saved body, a version in the
 * history — where a placeholder names nothing.
 */
const QueuedFilesContext = createContext<FileQueue<File> | null>(null)

export const QueuedFilesProvider = ({ files, children }: { files: FileQueue<File>; children: ReactNode }) => (
  <QueuedFilesContext.Provider value={files}>{children}</QueuedFilesContext.Provider>
)

/** The files the editor holds, for a drawing's preview to read its `<image>`s from (#339). Null outside an editor. */
export const useQueuedFiles = (): FileQueue<File> | null => useContext(QueuedFilesContext)

/**
 * A body's `alayashiki-file:local-<id>`: a file that was dropped into an
 * editor and is uploaded when it saves.
 *
 * In the editor's preview it is the file itself — a picture drawn from the
 * `File` in memory, or its name with a note that it is attached on save.
 * Anywhere else, or once the editor no longer holds the file, it is the name
 * and a note that it was never attached: never a link, because there is no
 * file to link to.
 */
export const QueuedFile = ({ localId, label, image }: { localId: string; label: string; image: boolean }) => {
  const t = useT()
  const file = useContext(QueuedFilesContext)?.get(localId)
  const picture = image && file !== undefined && isInlineImageType(file.type) ? file : undefined
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    if (!picture) return
    const url = URL.createObjectURL(picture)
    setSrc(url)
    return () => {
      URL.revokeObjectURL(url)
      setSrc(null)
    }
  }, [picture])

  if (picture && src) return <img className="file-image" src={src} alt={label} />
  return (
    <span className="file-queued">
      {label} <span className="hint">({t(file ? 'files.attachOnSave' : 'files.notAttached')})</span>
    </span>
  )
}
