'use client'

/**
 * An SVG page's body on screen (#339): drawn as a picture, never as markup.
 *
 * **Drawn as an image, from a `blob:` URL.** The source is parsed and cut down
 * to the allowlist (`sanitizeSvg`), its pictures are read in as `data:` URIs
 * (`svg-images.ts`), and what results is drawn by an `<img>`. An image runs no
 * script, follows no link and loads nothing from outside itself, whatever got
 * past the allowlist — the allowlist is the first wall and the image the
 * second. Nothing of the drawing is put into this page's DOM.
 *
 * **No URL reaches the page.** A picture's bytes are fetched with a
 * five-minute `fileUrl` as the Markdown renderer's pictures are (`FileImage`),
 * and only the bytes go into the drawing.
 *
 * Source that does not parse is shown as source, with where it broke: the body
 * is kept as written, and the person or agent who wrote it is told why it does
 * not draw rather than shown nothing.
 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { sanitizeSvg, serializeSvg, svgSummaryText } from '../../amplify/shared/svg'
import { LOCAL_FILE_PREFIX } from './file-links'
import { useQueuedFiles } from './file-view'
import { useT } from './locale'
import { ImageCache, drawableType, readImages, toDataUri, type ImageRead, type MissingImage } from './svg-images'

/** A picture that is not one of the types a drawing shows: said in the reader's language. */
const NOT_IMAGE = 'notImage'
/** A picture dropped into an editor that no longer holds the file. */
const NOT_ATTACHED = 'notAttached'

const cache = new ImageCache()

/**
 * A workspace file, read for a drawing. The client is imported when a drawing
 * with pictures is drawn rather than at the top, as `FileImage` does: this
 * module is reached where no API is configured, and tests draw it there.
 */
const readWorkspaceImage = (fileId: string): Promise<ImageRead> =>
  cache.read(fileId, async () => {
    const { client } = await import('./client')
    const { data, errors } = await client.queries.fileUrl({ fileId })
    if (errors?.length || !data) {
      console.error('fileUrl for a drawing’s picture failed', { fileId, errors })
      return { kind: 'missing', reason: errors?.[0]?.message ?? 'fileUrl answered nothing' }
    }
    const type = drawableType(data.contentType)
    if (!type) return { kind: 'missing', reason: NOT_IMAGE }
    // No credentials: the URL is the whole of the authority, and the bucket's CORS answers any origin for a GET.
    const response = await fetch(data.url, { credentials: 'omit', referrerPolicy: 'no-referrer' })
    if (!response.ok) {
      // The status only: S3's error body can quote the request back.
      console.error('fetching a drawing’s picture failed', { fileId, status: response.status })
      return { kind: 'missing', reason: `HTTP ${response.status}` }
    }
    return { kind: 'data', uri: toDataUri(await response.arrayBuffer(), type) }
  })

/** A file the editor holds and has not uploaded: read from memory, as the Markdown preview draws one. */
const readLocalImage = async (file: File | undefined): Promise<ImageRead> => {
  if (!file) return { kind: 'missing', reason: NOT_ATTACHED }
  const type = drawableType(file.type)
  if (!type) return { kind: 'missing', reason: NOT_IMAGE }
  return { kind: 'data', uri: toDataUri(await file.arrayBuffer(), type) }
}

export const SvgView = ({ source, showRemoved = false }: { source: string; showRemoved?: boolean }) => {
  const t = useT()
  const queued = useQueuedFiles()
  const sanitized = useMemo(() => sanitizeSvg(source), [source])
  const [drawn, setDrawn] = useState<{ src: string; missing: MissingImage[] } | null>(null)
  /** The URL on screen, revoked only once the next one replaces it, so a preview does not blink while it is typed in. */
  const shown = useRef<string | null>(null)

  useEffect(() => {
    if (!sanitized.ok) return
    let live = true
    void (async () => {
      const { images, missing } = await readImages(sanitized.fileIds, (fileId) =>
        fileId.startsWith(LOCAL_FILE_PREFIX) ? readLocalImage(queued?.get(fileId)) : readWorkspaceImage(fileId),
      )
      if (!live) return
      const src = URL.createObjectURL(new Blob([serializeSvg(sanitized.root, images)], { type: 'image/svg+xml' }))
      if (shown.current) URL.revokeObjectURL(shown.current)
      shown.current = src
      setDrawn({ src, missing })
    })()
    return () => {
      live = false
    }
  }, [sanitized, queued])

  useEffect(
    () => () => {
      if (shown.current) URL.revokeObjectURL(shown.current)
      shown.current = null
    },
    [],
  )

  if (!sanitized.ok) {
    return (
      <div className="svg-view">
        <p className="error">
          {t('svg.invalid')} {sanitized.error}
        </p>
        <pre className="svg-source">{source}</pre>
      </div>
    )
  }
  return (
    <div className="svg-view">
      {drawn ? (
        <img className="svg-design" src={drawn.src} alt={svgSummaryText(source) || t('svg.alt')} />
      ) : (
        <p className="hint">{t('common.loading')}</p>
      )}
      {drawn && drawn.missing.length > 0 ? (
        <div className="error">
          <p>{t('svg.imagesMissing')}</p>
          <ul>
            {drawn.missing.map((one) => (
              <li key={one.fileId}>
                <code>{one.fileId}</code>:{' '}
                {one.reason === NOT_IMAGE
                  ? t('svg.notImage')
                  : one.reason === NOT_ATTACHED
                    ? t('files.notAttached')
                    : one.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {showRemoved && sanitized.removed.length > 0 ? (
        <p className="hint">
          {t('svg.removed')} {sanitized.removed.join(', ')}
        </p>
      ) : null}
    </div>
  )
}
