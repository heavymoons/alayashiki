'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { LegacyNotice } from '@/lib/legacy-notice'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { canLoadMore, empty, isCurrent, settle, type Answer, type Shown } from '@/lib/listing'
import { useLocale, useT } from '@/lib/locale'
import {
  type PurgeRefusal,
  aboutWhatIsShowing,
  purgeOffered,
  purgeRefusal,
} from '@/lib/purge'
import {
  applies,
  checksumOf,
  currentVersion,
  foldedIn,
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
  const [shown, setShown] = useState<Shown<Entry>>(() => empty())
  /** A directory listing is being loaded from its first page. Only the latest load clears it. */
  const [reloading, setReloading] = useState(false)
  const [fetchingMoreEntries, setFetchingMoreEntries] = useState(false)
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
  /*
   * Who placed the opened file, which is one of the two axes that decide
   * whether destroying it is offered at all.
   *
   * Asked for the one file on screen rather than carried in the listing.
   * `DirectoryEntry` has no creator, and widening it would put the answer in
   * every row that never asks the question.
   */
  const [owner, setOwner] = useState<string | null>(null)
  /** Whether the warning is up. Nothing calls `purgeObject` from the other state. */
  const [confirming, setConfirming] = useState(false)
  /** A refusal shown as the one it is, rather than folded into `error`. */
  const [refusal, setRefusal] = useState<PurgeRefusal | null>(null)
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
  /*
   * The directory listing's generation, moved on by every load of its first
   * page — walking somewhere, and every refresh after a write too.
   *
   * Not `walkedTo`. That one answers "is the reader still standing where this
   * began", and a refresh must not advance it: two writes in the same directory
   * would each drop the other's refresh as though the reader had walked away.
   * This one answers "is the list on screen still the one this page belongs
   * to", and a refresh has to advance it: the next page of the list a refresh
   * replaced would otherwise be appended beneath the list that replaced it.
   */
  const listed = useRef(0)
  /** The directory page in flight, so a second click on the same one does nothing. */
  const pagingEntries = useRef<string | null>(null)
  /**
   * The entry a refresh after a write put on the first page although the index
   * had not listed it there, and the generation of the list it was put in.
   * Later pages of that list leave it out: see `foldedIn`.
   */
  const folded = useRef<{ generation: number; objectId: string | null }>({
    generation: 0,
    objectId: null,
  })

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
    // A refresh for a directory already left is not begun at all. Begun, it would
    // move the listing's generation on and drop the load of the place the reader
    // is standing in now.
    if (!applies(token, walkedTo.current)) return
    const started = (listed.current += 1)
    setReloading(true)
    try {
      const { data, errors } = await client.queries.listDirectory({ parentObjectId, limit: 100 })
      if (!applies(token, walkedTo.current)) return
      if (errors?.length) {
        console.error('listing the directory failed', parentObjectId, errors)
        if (isCurrent(started, listed.current)) setError(errors[0]?.message ?? 'listDirectory failed')
        apply({ kind: 'reload-failed' }, started)
        return
      }
      const items = (data?.items ?? []) as Entry[]
      // `byParentName` is an index, and an index is not readable the instant the
      // write that fills it returns. A file that was just committed is folded in
      // from what the commit said, so the moment somebody is watching for it is
      // not the moment it is missing. The first page only: it is where the list
      // starts, and a later page is no place to put it.
      if (isCurrent(started, listed.current)) {
        folded.current = {
          generation: started,
          objectId: latest ? foldedIn(items, latest, (entry) => entry.objectId) : null,
        }
      }
      apply(
        {
          kind: 'reset',
          page: {
            items: latest ? withLatest(items, latest, (entry) => entry.objectId) : items,
            cursor: data?.cursor,
          },
        },
        started,
      )
    } catch (cause) {
      console.error('listing the directory threw', parentObjectId, cause)
      if (!applies(token, walkedTo.current)) return
      if (isCurrent(started, listed.current)) setError(cause instanceof Error ? cause.message : 'listing the directory failed')
      apply({ kind: 'reload-failed' }, started)
    } finally {
      if (listed.current === started) setReloading(false)
    }
  }

  const apply = (answer: Answer<Entry>, startedUnder: number) => {
    const current = listed.current
    setShown((shown) => settle(shown, answer, startedUnder, current))
  }

  /** Loads the directory again after a load failed, from the button beside the notice. */
  const retryEntries = () => {
    setError(null)
    void load(here, walkedTo.current)
  }

  /** The next page of this directory, added beneath what is already shown. */
  const loadMoreEntries = async () => {
    const cursor = shown.list.cursor
    if (
      !cursor ||
      !canLoadMore(shown, { busy, reloading }) ||
      pagingEntries.current === cursor
    ) {
      return
    }
    // The generation of the list this cursor was read from, not the counter.
    const started = shown.generation
    pagingEntries.current = cursor
    setFetchingMoreEntries(true)
    try {
      const { data, errors } = await client.queries.listDirectory({
        parentObjectId: here,
        limit: 100,
        cursor,
      })
      if (errors?.length) {
        console.error('listing more of the directory failed', here, errors)
        if (isCurrent(started, listed.current)) setError(errors[0]?.message ?? 'listDirectory failed')
        return
      }
      const guest = folded.current.generation === started ? folded.current.objectId : null
      const items = ((data?.items ?? []) as Entry[]).filter((entry) => entry.objectId !== guest)
      apply({ kind: 'append', page: { items, cursor: data?.cursor } }, started)
    } catch (cause) {
      console.error('listing more of the directory threw', here, cause)
      if (isCurrent(started, listed.current)) setError(cause instanceof Error ? cause.message : 'listing more of the directory failed')
    } finally {
      pagingEntries.current = null
      setFetchingMoreEntries(false)
    }
  }

  const entries = shown.list.items

  const closeDetail = () => {
    chose.current += 1
    showing.current = null
    paging.current = null
    setFetchingMore(false)
    setOpened(null)
    setHistory([])
    setPreview(null)
    setMore(null)
    // The warning belongs to the file it was raised about. Left standing, the
    // next file opened would inherit a confirmation somebody gave for another.
    setOwner(null)
    setConfirming(false)
    setRefusal(null)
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
      if (target && committed.data && aboutWhatIsShowing(target.objectId, showing.current)) {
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
    setOwner(null)
    setConfirming(false)
    setRefusal(null)

    /*
     * Who placed it, started here and read below.
     *
     * A failure answers `null` rather than throwing, and `null` leaves the
     * destroy action offered to admins only. That is the safe direction: the
     * server decides either way, and the cost of the screen being wrong is a
     * button that is not shown rather than one that is shown and refused.
     */
    const placedBy = client.queries
      .readObject({ objectId: entry.objectId })
      .then((answer) => answer.data?.createdByActorId ?? null)
      .catch(() => null)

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

    const placed = await placedBy
    // The same token again: this answer belongs to the file that was opened,
    // and a creator applied to whatever is on screen now would decide the one
    // destructive action here from the wrong file's row.
    if (!applies(token, chose.current)) return
    setOwner(placed)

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

  /**
   * Destroy what this file's revisions said, once somebody has said so twice.
   *
   * The one call in this system that takes something out of history rather
   * than adding to it, and the only route to it a person has: it is refused to
   * agents and appears in no MCP tool list, so without this button whoever
   * pasted a secret a minute ago has nowhere to undo it.
   *
   * No `expectedRevisionId`, because there is none to send. A compare-and-swap
   * would say "destroy this version and not the one after it", and partial
   * redaction is refused — the unit is the object with all of its revisions.
   * The request holds itself to the version it read the tags from, and says so
   * when it loses, which is the `conflict` refusal below.
   *
   * A refusal goes to `refusal` rather than to `error`, because the four are
   * different answers: two are about this deployment and are fixed by somebody
   * else, one is fixed by pressing the button again, and one will never
   * succeed for this person.
   *
   * **Both of its answers ask one question: is what is on screen what this
   * answer is about?** Rows stay clickable while a purge is in flight, so
   * pressing *Destroy it* and then clicking any row — another file, or the same
   * one again — means the answer arrives after the selection has moved. Asked
   * as identity it is one rule for both: a refusal is what the reader is owed
   * about the file in front of them, and closing the pane is refusing to leave
   * a *Destroy the content* button on something that has just left the listing.
   * A purge is about the object, not about the moment somebody clicked it.
   *
   * **It is `aboutWhatIsShowing` rather than `applies` for that reason**, and
   * this is the one place on this page where the difference bites. Everything
   * else here holds a late answer to the selection episode it was asked from,
   * which is right for a preview or a history: rendered under another file's
   * heading they combine two files into one thing that is true of neither.
   * Re-clicking a row starts a new episode without changing the subject, so an
   * episode comparison would treat somebody looking straight at the file as
   * having walked away from it — telling them nothing about the purge they just
   * asked for, and leaving the pane open on a file that is gone.
   *
   * **The directory refetch keeps its own guard**, `startedWalk`, because it
   * asks a genuinely different question: not "is this the file on screen" but
   * "is this still the directory they are standing in".
   *
   * The request carries its own `objectId` throughout and destroys nothing
   * else. What goes wrong when a guard is wrong is what the reader is told,
   * which on a screen about destroying things is the whole of it.
   */
  const purge = async (entry: Entry) => {
    setError(null)
    setRefusal(null)
    setBusy(true)
    const startedAt = here
    const startedWalk = walkedTo.current
    try {
      const { errors } = await client.mutations.purgeObject({ objectId: entry.objectId })
      // Asked once, because it is one question and both answers ask it.
      const onScreen = aboutWhatIsShowing(entry.objectId, showing.current)
      if (errors?.length) {
        // Told to whoever is looking at this file, or to nobody. Rendered
        // against another file it would read as that file's refusal.
        if (onScreen) setRefusal(purgeRefusal(errors[0]?.message ?? 'the purge was refused'))
        return
      }
      // Shut rather than reopened. What is on screen was this file's history
      // with its bytes offered for download, and none of that is true now —
      // unless what is on screen is a different file, in which case shutting it
      // would close a pane nothing has happened to.
      if (onScreen) closeDetail()
      await load(startedAt, startedWalk)
    } finally {
      setBusy(false)
    }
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
      <LegacyNotice />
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
        {/* Empty and ended, not merely empty: deleted entries are dropped after a
            page is read, so a page can hold no rows and still have more after it. */}
        {entries.length === 0 && shown.list.cursor === null ? (
          <p className="hint">This directory is empty.</p>
        ) : null}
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
      {shown.list.cursor && !shown.stale ? (
        <button
          type="button"
          disabled={!canLoadMore(shown, { busy, reloading }) || fetchingMoreEntries}
          onClick={() => void loadMoreEntries()}
        >
          More entries
        </button>
      ) : null}
      {shown.stale ? (
        <p className="hint">
          This directory is as it was before loading it again failed, and more of it cannot be
          shown until it loads.{' '}
          <button type="button" disabled={busy || reloading} onClick={retryEntries}>
            Load again
          </button>
        </p>
      ) : null}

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

          {/* Whoever placed it, or an admin. The server decides — it reads
              `Object.createdByActorId` and the role — and this is here so that
              a button certain to be refused is not put in front of anybody. */}
          {purgeOffered({ kind: opened.kind, createdByActorId: owner, viewer }) ? (
            <section className="detail">
              <h2>Destroy the content</h2>
              {confirming ? (
                <>
                  <p>
                    <strong>What goes</strong>, for every version of this file at once: the
                    uploaded bytes, and every stored version and delete marker of them; any text
                    spilled to storage; whatever was written down about what this file is; its
                    title; and its tags. A tag is free text — it can be a filename, a person’s
                    name, or the secret itself — so leaving the tags would leave the thing being
                    destroyed indexed under them. What <em>other</em> files are tagged with is
                    untouched. And the file itself goes from this directory: a purge does
                    everything deleting it would do before it destroys anything, so the row leaves
                    the listing and the tree, and what is left of it is a tombstone called
                    “[purged]”.
                  </p>
                  <p>
                    <strong>What stays</strong>: which revision was written when and by whom, the
                    chain that links them, the change-feed keys that tell readers the file went
                    away, and the record that this purge happened — who asked for it, and when.
                    Authorship survives the tags going, because it was never a tag that recorded
                    it. The record of a purge cannot itself be purged.
                  </p>
                  <p>
                    <strong>This cannot be undone.</strong> Pressing it makes the content
                    unreachable now and writes down a job; a worker destroys the stored bytes
                    afterwards. A download link handed out just before this keeps working until it
                    expires — five minutes at most — and stops for good when that worker deletes
                    the version it names. The worker runs hourly, so in practice the link expires
                    long before it gets there.
                  </p>
                  <p>
                    <strong>It is not an undo: it cannot recall what has already been read.</strong>{' '}
                    By the time anybody notices a pasted key, agents have retrieved it, model
                    providers have received it, and it is sitting in session transcripts this
                    deployment has never touched. A credential that reached alayashiki is one to{' '}
                    <strong>rotate</strong>, not one to delete. This is what you do afterwards —
                    second.
                  </p>
                  <p className="hint">
                    One thing can outlive it, if this file was deleted before now. A deletion
                    writes down what it owes the vocabulary and a worker pays it; if that job had
                    already closed, this purge has nothing to take over, and the file’s tag
                    strings stay in the tallies — they are the keys of those rows, not values in
                    them — until a later sweep drops the rows whose count has reached zero.
                  </p>
                  <div className="row">
                    <button type="button" disabled={busy} onClick={() => void purge(opened)}>
                      Destroy it
                    </button>
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        setConfirming(false)
                        setRefusal(null)
                      }}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="hint">
                    Destroying what this file’s revisions said, leaving the revisions standing. It
                    is the one thing here that takes something out of history rather than adding to
                    it, and no agent can ask for it.
                  </p>
                  <div className="row">
                    <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
                      Destroy the content…
                    </button>
                  </div>
                </>
              )}

              {/* Four refusals, four answers. The server's own words, and then
                  what this screen knows about what to do with them. */}
              {refusal ? (
                <>
                  <p className="error" data-refusal={refusal.kind}>
                    {refusal.message}
                  </p>
                  {refusal.guidance ? <p className="hint">{refusal.guidance}</p> : null}
                </>
              ) : null}
            </section>
          ) : null}
        </section>
      ) : null}

      <p className="hint">
        A directory has to be empty before it can be deleted, and deleting anything leaves its
        revisions readable.
      </p>
    </Chrome>
  )
}
