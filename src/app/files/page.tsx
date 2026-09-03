'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import {
  applies,
  checksumOf,
  currentVersion,
  formatBytes,
  isStaleWrite,
  previewKind,
  sendableHeaders,
  versionState,
  withinUploadLimit,
  withLatest,
} from '@/lib/uploads'
import { useViewer } from '@/lib/viewer'

type Entry = {
  objectId: string
  kind: string
  title: string
  currentRevisionId: string
  updatedAt: string
}

type Revision = {
  revisionId: string
  createdAt: string
  createdByActorId: string
  createdByAgent?: string | null
  artifactId?: string | null
  artifactSize?: number | null
  artifactExpiresAt?: string | null
}

/** The root has a fixed id; every other node is reached by the id its parent listed. */
const ROOT = 'root'

/**
 * How long the bytes are kept, asked once and answered in two words.
 *
 * Permanent by default here, because walking into a directory and choosing a
 * name is already the decision to keep something. The other route into this
 * system — handing a file over without saying where — defaults the other way,
 * and for the same reason.
 */
type Retention = 'permanent' | 'ephemeral'

const RETENTIONS: Retention[] = ['permanent', 'ephemeral']

/** What an upload is doing, so that a stalled one can be told from a slow one. */
type Progress = { phase: string; percent?: number } | null

export default function Files() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  // The trail is how a path is shown without one being stored: names are not
  // identity here, so the UI remembers where it walked.
  const [trail, setTrail] = useState<{ objectId: string; title: string }[]>([
    { objectId: ROOT, title: 'root' },
  ])
  const [entries, setEntries] = useState<Entry[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [retention, setRetention] = useState<Retention>('permanent')
  const [progress, setProgress] = useState<Progress>(null)
  const [opened, setOpened] = useState<Entry | null>(null)
  const [history, setHistory] = useState<Revision[]>([])
  const [preview, setPreview] = useState<{ url: string; label: string } | null>(null)
  const [more, setMore] = useState<string | null>(null)
  const [fetchingMore, setFetchingMore] = useState(false)
  const chooser = useRef<HTMLInputElement>(null)
  // Which file the next chosen bytes replace. Null means a new one goes here.
  const replacing = useRef<Entry | null>(null)
  /*
   * What the screen is waiting for, so that an answer to something else can be
   * recognised and dropped.
   *
   * Counters rather than ids, and **only a person's choice advances one**. An
   * id cannot tell two requests for the same thing apart, so a slow preview of
   * a file could still overwrite the fresh one taken after it was replaced. And
   * a refresh that set the token would defeat the whole thing: a listing
   * arriving for a directory left behind would announce itself as the one being
   * waited for and overwrite the one on screen.
   *
   * Kept in refs rather than in state because they are read inside promises
   * that started before the render this is comparing against — state would give
   * them the value they closed over, which is the value being checked for.
   */
  const walkedTo = useRef(0)
  const chose = useRef(0)
  /** Which file the detail is showing, for deciding whether a refresh still belongs. */
  const showing = useRef<string | null>(null)
  /** The page of history in flight, so a second click on the same one does nothing. */
  const paging = useRef<string | null>(null)

  const here = trail[trail.length - 1]?.objectId ?? ROOT

  useEffect(() => {
    if (!viewer) return
    void (async () => {
      await load(ROOT, walkedTo.current)
    })()
  }, [viewer])

  /**
   * One directory's contents, discarded if the reader has walked on.
   *
   * The token is handed in rather than taken here. A refresh borrows whatever
   * is current — so an upload that finishes after the reader walked away is
   * dropped — while walking somewhere new advances it, which is what makes the
   * answer to the place they left stale.
   */
  const load = async (parentObjectId: string, token: number, latest?: Entry) => {
    const { data, errors } = await client.queries.listDirectory({ parentObjectId, limit: 100 })
    if (!applies(token, walkedTo.current)) return
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listDirectory failed')
      return
    }
    const items = (data?.items ?? []) as Entry[]
    // `byParentName` is an index, and an index is not readable the instant the
    // write that fills it returns. A file that was just committed is folded in
    // from what the commit said, so the moment somebody is watching for it is
    // not the moment it is missing.
    setEntries(latest ? withLatest(items, latest, (entry) => entry.objectId) : items)
  }

  const closeDetail = () => {
    chose.current += 1
    showing.current = null
    paging.current = null
    setFetchingMore(false)
    setOpened(null)
    setHistory([])
    setPreview(null)
    setMore(null)
  }

  const open = async (entry: Entry) => {
    if (entry.kind !== 'directory') return
    closeDetail()
    setTrail([...trail, { objectId: entry.objectId, title: entry.title }])
    setError(null)
    // Walking somewhere is a choice, and a choice is what advances the token.
    await load(entry.objectId, (walkedTo.current += 1))
  }

  const goTo = async (index: number) => {
    const next = trail.slice(0, index + 1)
    closeDetail()
    setTrail(next)
    setError(null)
    await load(next[next.length - 1]!.objectId, (walkedTo.current += 1))
  }

  const act = async (run: () => Promise<{ errors?: readonly { message: string }[] }>) => {
    setError(null)
    setBusy(true)
    // Both halves of where this began: the directory, and the count that says
    // nobody has walked away from it since. Reading the count when the write
    // returns would compare the current place against itself and always agree.
    const startedAt = here
    const startedWalk = walkedTo.current
    try {
      const { errors } = await run()
      if (errors?.length) {
        setError(errors[0]?.message ?? 'the operation failed')
        return
      }
      await load(startedAt, startedWalk)
    } finally {
      setBusy(false)
    }
  }

  /*
   * Directories only. There used to be a "New file" beside this, which called
   * the same thing with a different kind and made a file with no bytes in it —
   * a record that looks openable and is not. A file arrives by being uploaded.
   */
  const createDirectory = async () => {
    if (!name.trim()) return
    await act(() =>
      client.mutations.createNode({ kind: 'directory', parentObjectId: here, title: name }),
    )
    setName('')
  }

  /**
   * Put the bytes where the reservation says, reporting how far they have got.
   *
   * `XMLHttpRequest` rather than `fetch`, for the one thing it still does
   * better: a hundred megabytes over a slow line is minutes of silence
   * otherwise, and silence is indistinguishable from a stall.
   */
  const put = (url: string, headers: [string, string][], body: ArrayBuffer) =>
    new Promise<void>((resolve, reject) => {
      const request = new XMLHttpRequest()
      request.open('PUT', url, true)
      for (const [header, value] of headers) request.setRequestHeader(header, value)
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          setProgress({ phase: 'Sending', percent: Math.round((event.loaded / event.total) * 100) })
        }
      }
      request.onload = () =>
        request.status >= 200 && request.status < 300
          ? resolve()
          : reject(new Error(`the storage service refused the bytes (${request.status})`))
      request.onerror = () => reject(new Error('the bytes could not be sent'))
      request.send(body)
    })

  /**
   * One route, whatever the size, and one route whether this is a new file or a
   * replacement.
   *
   * Reserve, PUT, commit. The server also offers a single-call route capped at
   * a megabyte, and it is not used here: it chooses the directory itself, and
   * a screen where somebody has walked somewhere and typed a name has already
   * been told the directory. It cannot replace an existing file either, so
   * using it would mean two upload paths with two sets of failure to get right.
   *
   * A new file needs a node before an upload can be reserved against it, and
   * that node is written by its own transaction. It is created **unlisted**:
   * it exists, and its parent's listing does not mention it until
   * `completeUpload` publishes it in the transaction that records the bytes.
   *
   * That is the only version of this that holds. Undoing it here would depend
   * on this page still running — and a hundred megabytes is minutes, in which
   * a tab is closed, a laptop sleeps, a network drops. Whatever happens to the
   * browser, nothing was ever shown that could not be opened; what is left is
   * a row nothing in the tree points at, which is the same thing a tombstone
   * is and is treated the same way.
   */
  const upload = async (file: File) => {
    const target = replacing.current
    replacing.current = null

    const verdict = withinUploadLimit(file.size)
    if (!verdict.ok) {
      setError(verdict.reason)
      return
    }

    setError(null)
    setBusy(true)
    // Where this upload was begun. It may not be where the reader is standing
    // when it ends, and the listing that follows belongs to the one they are
    // standing in.
    const startedAt = here
    const startedWalk = walkedTo.current
    try {
      setProgress({ phase: 'Reading' })
      const bytes = await file.arrayBuffer()
      const checksumSha256 = await checksumOf(bytes)

      let objectId: string
      let expectedRevisionId: string
      if (target) {
        objectId = target.objectId
        expectedRevisionId = target.currentRevisionId
      } else {
        setProgress({ phase: 'Creating' })
        const made = await client.mutations.createNode({
          kind: 'file',
          parentObjectId: startedAt,
          title: file.name,
          // Nothing appears in the directory until the bytes are recorded.
          unlisted: true,
        })
        if (made.errors?.length || !made.data) {
          setError(made.errors?.[0]?.message ?? 'the file could not be created')
          return
        }
        objectId = made.data.objectId
        expectedRevisionId = made.data.revisionId
      }

      setProgress({ phase: 'Reserving' })
      const reserved = await client.mutations.initiateUpload({
        objectId,
        size: file.size,
        checksumSha256,
        // The browser's guess from the extension, recorded as claimed. Nothing
        // decides anything on it.
        declaredMimeType: file.type || undefined,
        retention,
      })
      if (reserved.errors?.length || !reserved.data) {
        setError(reserved.errors?.[0]?.message ?? 'the upload could not be reserved')
        return
      }

      setProgress({ phase: 'Sending', percent: 0 })
      await put(reserved.data.url, sendableHeaders(reserved.data.requiredHeaders), bytes)

      setProgress({ phase: 'Recording' })
      const committed = await client.mutations.completeUpload({
        artifactId: reserved.data.artifactId,
        objectId,
        expectedRevisionId,
      })
      if (committed.errors?.length) {
        const message = committed.errors[0]?.message ?? 'the upload could not be recorded'
        setError(message)
        // A compare-and-swap that lost was lost against a revision this screen
        // does not have. Without going back for it, every retry sends the whole
        // file again and fails on the same stale id.
        if (isStaleWrite(message)) await load(startedAt, startedWalk)
        return
      }

      /*
       * What the commit said, in the shape the screen shows.
       *
       * The listings this file now belongs to are secondary indexes, and an
       * index is not readable the instant the write that fills it returns. So
       * the result is folded into what the index gives back rather than the
       * screen re-reading and hoping — the moment somebody is watching for
       * their upload to appear is exactly the moment it would be missing.
       */
      const revisionId = String(committed.data?.revisionId ?? '')
      const entry: Entry = {
        objectId,
        kind: 'file',
        title: target?.title ?? file.name,
        currentRevisionId: revisionId,
        updatedAt: String(committed.data?.updatedAt ?? new Date().toISOString()),
      }
      const revision: Revision = {
        revisionId,
        createdAt: entry.updatedAt,
        createdByActorId: viewer?.memberId ?? '',
        createdByAgent: 'web',
        artifactId: committed.data?.artifactId,
        artifactSize: committed.data?.artifactSize,
        artifactExpiresAt: committed.data?.artifactExpiresAt,
      }

      // The token as it stands: if the reader walked elsewhere while this was
      // sending, the listing they are looking at is not this one.
      await load(startedAt, startedWalk, entry)

      // Reopened so the new revision is on screen beside the ones it did not
      // replace. That a replacement is a version rather than an overwrite is
      // the claim this screen makes, and it is only made where it can be seen.
      //
      // Only if the detail is still showing this file, and on the id the commit
      // returned rather than the one this started from: what the file *is* now
      // is the revision just written, and reopening on the old one would
      // preview the bytes it replaced as though they were still the file.
      if (target && committed.data && showing.current === target.objectId) {
        await openFile({ ...target, currentRevisionId: revisionId }, revision)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setProgress(null)
      setBusy(false)
    }
  }

  /**
   * Everything this file has been, and whichever of it can still be shown.
   *
   * The history is the point of the permanent side: a replacement is a new
   * revision rather than an overwrite, and that is only true in a way anybody
   * can use if the earlier ones are on screen and can still be fetched.
   */
  const openFile = async (entry: Entry, latest?: Revision) => {
    const token = (chose.current += 1)
    showing.current = entry.objectId
    paging.current = null
    setFetchingMore(false)
    setError(null)
    setOpened(entry)
    setPreview(null)
    setHistory([])
    setMore(null)

    const { data, errors } = await client.queries.listRevisions({
      objectId: entry.objectId,
      limit: 50,
    })
    /*
     * Open one file, open another, and the first answers last: the heading
     * would say the second while the history said the first, and a download
     * from that pairs one file's id with the other's version. The same file
     * twice is the same problem — a preview taken before a replacement, back
     * after it — which is why this counts rather than compares ids.
     */
    if (!applies(token, chose.current)) return
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listRevisions failed')
      return
    }
    const fetched = (data?.items ?? []) as Revision[]
    // `byObjectTime` is an index, so the version just committed may not be in
    // it yet. What the commit said is folded in rather than waited for.
    const revisions = latest ? withLatest(fetched, latest, (item) => item.revisionId) : fetched
    setHistory(revisions)
    setMore(data?.cursor ?? null)

    // The version this file *is*, not the newest one that happens to still be
    // readable. An expired current version leaves no preview, and the history
    // beneath says which versions have gone.
    const current = currentVersion(revisions, entry.currentRevisionId, new Date())
    if (current) await showPreview(entry, current.revisionId, token)
  }

  /** Older revisions, a page at a time. A history is not bounded by a screenful. */
  const loadMore = async () => {
    // The same page twice adds the same versions twice. A click while one is in
    // flight is the ordinary way that happens.
    if (!opened || !more || paging.current === more) return
    const token = chose.current
    paging.current = more
    setFetchingMore(true)
    try {
      const { data, errors } = await client.queries.listRevisions({
        objectId: opened.objectId,
        limit: 50,
        cursor: more,
      })
      if (!applies(token, chose.current)) return
      if (errors?.length) {
        setError(errors[0]?.message ?? 'listRevisions failed')
        return
      }
      setHistory((shown) => [...shown, ...((data?.items ?? []) as Revision[])])
      setMore(data?.cursor ?? null)
    } finally {
      if (applies(token, chose.current)) {
        paging.current = null
        setFetchingMore(false)
      }
    }
  }

  /**
   * Fetch a link and, if the file claims to be a picture, put it in the page.
   *
   * The claim decides only whether it is worth asking. What renders is an
   * `<img>`, which cannot be talked into running anything: the browser decodes
   * the response as an image or reports an error, and markup arriving there is
   * markup that never executes. So a file that lied about its type shows a
   * broken preview and nothing else happens.
   */
  const showPreview = async (entry: Entry, revisionId: string, token: number) => {
    const { data, errors } = await client.queries.getDownloadUrl({
      objectId: entry.objectId,
      revisionId,
    })
    if (errors?.length || !data) return
    if (!applies(token, chose.current)) return
    if (previewKind(data.declaredMimeType) !== 'image') return
    setPreview({ url: data.url, label: entry.title })
  }

  const download = async (entry: Entry, revisionId?: string) => {
    setError(null)
    const { data, errors } = await client.queries.getDownloadUrl({
      objectId: entry.objectId,
      revisionId,
    })
    if (errors?.length || !data) {
      setError(errors?.[0]?.message ?? 'this file has no uploaded body yet')
      return
    }
    // A short-lived link the browser follows itself: no endpoint of ours serves
    // bytes, and no cookie authorises one.
    window.open(data.url, '_blank', 'noreferrer')
  }

  const choose = (target: Entry | null) => {
    replacing.current = target
    setError(null)
    chooser.current?.click()
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>
          Your account exists but has not been admitted to this workspace yet. An administrator
          approves it from the members screen; nothing here answers until then.
        </p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  return (
    <Chrome title={t('nav.files')} wide>
      <nav className="row">
        {trail.map((step, index) => (
          <button key={step.objectId} type="button" className="link" onClick={() => goTo(index)}>
            {step.title}
            {index < trail.length - 1 ? ' /' : ''}
          </button>
        ))}
      </nav>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void createDirectory()
        }}
      >
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <span className="hint">Keep the bytes</span>
        {/* A row of pressed buttons rather than a select, as the language
            choice on the account screen is: two options read better side by
            side than folded into a control that has to be opened. */}
        <div className="row">
          {RETENTIONS.map((choice) => (
            <button
              key={choice}
              type="button"
              disabled={busy}
              aria-pressed={choice === retention}
              onClick={() => setRetention(choice)}
            >
              {choice === 'permanent' ? 'Indefinitely' : 'For a week'}
            </button>
          ))}
        </div>
        <p className="hint">
          A file uploaded for a week keeps its name, its tags and every revision. Only the bytes go,
          which is why it is no place for a secret: what gets written about a file outlives it.
        </p>
        <div className="row">
          <button type="button" disabled={busy} onClick={() => createDirectory()}>
            New directory
          </button>
          <button type="button" disabled={busy} onClick={() => choose(null)}>
            Upload a file
          </button>
        </div>
        {/* The chooser is driven from the buttons, so that uploading here and
            replacing a file below are the same act with a different target. */}
        <input
          ref={chooser}
          type="file"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0]
            // Cleared so that choosing the same file twice still fires.
            e.target.value = ''
            if (file) void upload(file)
          }}
        />
      </form>

      {progress ? (
        <p className="hint" role="status">
          {progress.phase}
          {progress.percent === undefined ? '…' : ` ${progress.percent}%`}
        </p>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="rows">
        {entries.length === 0 ? <p className="hint">This directory is empty.</p> : null}
        {entries.map((entry) => (
          <li key={entry.objectId}>
            {entry.kind === 'directory' ? (
              <button type="button" className="link" onClick={() => open(entry)}>
                {entry.title}/
              </button>
            ) : (
              <button type="button" className="link" onClick={() => openFile(entry)}>
                {entry.title}
              </button>
            )}
            <span className="hint">{formatMoment(entry.updatedAt, locale)}</span>
            {entry.kind === 'file' ? (
              <>
                <button type="button" disabled={busy} onClick={() => choose(entry)}>
                  Replace
                </button>
                <button type="button" onClick={() => download(entry)}>
                  Download
                </button>
              </>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(() =>
                  client.mutations.deleteNode({
                    objectId: entry.objectId,
                    expectedRevisionId: entry.currentRevisionId,
                  }),
                )
              }
            >
              {t('common.delete')}
            </button>
          </li>
        ))}
      </ul>

      {opened ? (
        <section className="detail">
          <div className="bar">
            <h2>{opened.title}</h2>
            <button type="button" className="link" onClick={closeDetail}>
              {t('common.cancel')}
            </button>
          </div>

          {preview ? (
            <img
              className="preview"
              src={preview.url}
              alt={preview.label}
              onError={() => setPreview(null)}
            />
          ) : null}

          <h2>History</h2>
          <ul className="rows">
            {history.map((revision) => {
              const state = versionState(revision, new Date())
              return (
                <li key={revision.revisionId}>
                  <span className="hint">{formatMoment(revision.createdAt, locale)}</span>
                  <span>{revision.createdByAgent || 'web'}</span>
                  <span className="hint">
                    {state === 'text'
                      ? 'no bytes'
                      : formatBytes(Number(revision.artifactSize ?? 0))}
                  </span>
                  {state === 'available' ? (
                    <button type="button" onClick={() => download(opened, revision.revisionId)}>
                      Download
                    </button>
                  ) : null}
                  {state === 'expired' ? <span className="hint gone">Bytes expired</span> : null}
                </li>
              )
            })}
          </ul>
          {more ? (
            /* Disabled while a page is on its way, and guarded by the cursor in
               flight besides: a click landing before this re-renders would
               otherwise ask for the same page and add the same versions again. */
            <button type="button" disabled={fetchingMore} onClick={() => void loadMore()}>
              Older versions
            </button>
          ) : null}
          <p className="hint">
            Uploading again adds a revision rather than replacing one. An expired version is still
            history — who made it and when are still here; only its bytes have gone.
          </p>
        </section>
      ) : null}

      <p className="hint">
        A directory has to be empty before it can be deleted, and deleting anything leaves its
        revisions readable.
      </p>
    </Chrome>
  )
}
