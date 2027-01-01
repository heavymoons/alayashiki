'use client'

/**
 * Choosing a picture already attached in this wiki for a drawing (#339): this
 * page's own, or another page's found by its title. What is inserted is an
 * `<image>` naming the file by its id (`svgImageText`) — the same file, not a
 * copy, so one picture can serve many drawings.
 *
 * Only pictures a drawing shows are offered (`INLINE_IMAGE_TYPES`), and only
 * ones that are there: ready and not purged.
 */
import { useState } from 'react'

import { isInlineImageType } from './file-links'
import { useT } from './locale'

/** A file as `readPage` lists it: what is read of it to offer it. */
export type PickableFile = { fileId: string; name: string; contentType: string; status: string; purgeState?: string | null }

/** The files a drawing can show, in the order listed. */
export const pickableImages = <F extends PickableFile>(files: readonly (F | null | undefined)[]): F[] =>
  files.filter(
    (file): file is F =>
      Boolean(file) && file!.status === 'ready' && !file!.purgeState && isInlineImageType(file!.contentType),
  )

const ImageList = ({
  files,
  disabled,
  onInsert,
}: {
  files: readonly PickableFile[]
  disabled?: boolean
  onInsert: (fileId: string, name: string) => void
}) => {
  const t = useT()
  return (
    <ul className="link-list">
      {files.map((file) => (
        <li key={file.fileId} className="row wrap">
          <span>{file.name}</span>
          <button type="button" disabled={disabled} onClick={() => onInsert(file.fileId, file.name)}>
            {t('edit.svgInsert')}
          </button>
        </li>
      ))}
    </ul>
  )
}

export const SvgImagePicker = ({
  attached,
  disabled,
  onInsert,
}: {
  /** This page's files; none for a page not yet created. */
  attached: readonly PickableFile[]
  disabled?: boolean
  onInsert: (fileId: string, name: string) => void
}) => {
  const t = useT()
  const own = pickableImages(attached)
  const [title, setTitle] = useState('')
  const [other, setOther] = useState<{ title: string; files: PickableFile[]; cursor: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** Another page's pictures, by its title, from the start or after `cursor`. */
  const load = async (wanted: string, cursor: string | null) => {
    setBusy(true)
    setError(null)
    try {
      const { client } = await import('./client')
      const { data, errors } = await client.queries.readPage({ title: wanted, ...(cursor ? { filesCursor: cursor } : {}) })
      if (errors?.length || !data) {
        console.error('reading another page’s files failed', { title: wanted, errors })
        setError(errors?.[0]?.message ?? 'readPage answered nothing')
        return
      }
      const found = pickableImages(data.files ?? [])
      setOther((before) => ({
        title: wanted,
        files: cursor && before?.title === wanted ? [...before.files, ...found] : found,
        cursor: data.filesCursor ?? null,
      }))
    } catch (cause) {
      console.error('reading another page’s files threw', cause)
      setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="svg-images">
      <summary>{t('edit.svgImages')}</summary>
      <p className="hint">{t('edit.svgImagesThisPage')}</p>
      {own.length > 0 ? (
        <ImageList files={own} disabled={disabled} onInsert={onInsert} />
      ) : (
        <p className="hint">{t('edit.svgImagesNone')}</p>
      )}
      <div className="row wrap">
        <label>
          {t('edit.svgImagesOtherPage')}
          <input value={title} disabled={disabled || busy} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <button
          type="button"
          disabled={disabled || busy || title.trim() === ''}
          onClick={() => void load(title.trim(), null)}
        >
          {t('edit.svgImagesLoad')}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {other ? (
        other.files.length > 0 ? (
          <ImageList files={other.files} disabled={disabled} onInsert={onInsert} />
        ) : (
          <p className="hint">{t('edit.svgImagesOtherNone')}</p>
        )
      ) : null}
      {other?.cursor ? (
        <button type="button" disabled={disabled || busy} onClick={() => void load(other.title, other.cursor)}>
          {t('edit.svgImagesMore')}
        </button>
      ) : null}
    </details>
  )
}
