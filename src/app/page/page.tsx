'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/schema'
import { MAX_COMMENT_BYTES } from '@/../amplify/shared/constants'
import { utf8ByteLength } from '@/../amplify/shared/content'
import { issueKeyword, normalizeName } from '@/../amplify/shared/keys'
import { BookmarkToggle } from '@/lib/bookmarks'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { IssueIcon } from '@/lib/issue-icon'
import { useLocale, useT } from '@/lib/locale'
import { Markdown, type TaskToggle } from '@/lib/markdown'
import { browserWatchEnvironment, pageStamp, startPageWatch } from '@/lib/page-watch'
import { restoreAnchor, takeAnchor, type ScrollAnchor } from '@/lib/scroll-anchor'
import { afterSaved, runTaskToggle, saveTaskToggle } from '@/lib/task-toggle'
import { CLOSED, isOpenFor, toggledFor, type Disclosure } from '@/lib/list-view'
import { ListFooter, PageLinks, PageRows, type PageSummary } from '@/lib/page-list'
import { titleTrail } from '@/lib/page-tree'
import {
  backlinkKeyword,
  editHref,
  historyHref,
  keywordHref,
  newPageHref,
  pageArguments,
  pageHref,
  readAddress,
  refusalOf,
  titleFromPath,
  type PageAddress,
  type RefusalCode,
} from '@/lib/pages'
import { unwrap, useListing } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'
import { Byline } from '@/lib/byline-view'
import { NO_UPLOAD, uploadStarter } from '@/lib/file-upload'
import type { PageUpload } from '@/lib/file-upload'
import { PageFiles } from '@/lib/page-files'
import { SvgView } from '@/lib/svg-view'
import { ReorganisePanel } from '@/lib/reorganise-panel'

type View = NonNullable<Schema['readPage']['returnType']>
type Comment = NonNullable<Schema['PageComment']['type']>
type HistoryEntry = NonNullable<Schema['PageHistoryEntry']['type']>

type Failure = { code: RefusalCode | null; detail: string; pageId?: string }

/** Who wrote something: the agent if one did, or the member's id, shortened. */

/**
 * How many pages of `wanted` keywords are read to colour a page's links.
 *
 * Asking per link would be a `readPage` for every `[[...]]` on the page (#129
 * §2-3). The wanted list is read instead, as far as this, and a keyword not
 * found in it is drawn as an ordinary link: red is said only when it is known.
 */
const WANTED_PAGES = 10

/** How many pages of history are read for the hidden comments before saying "the rest is there". */
const HIDDEN_PAGES = 20

export default function PageScreen() {
  // `useSearchParams` suspends while the page is prerendered; the screen is
  // drawn in the browser, where the query is known.
  return (
    <Suspense fallback={null}>
      <PageBody />
    </Suspense>
  )
}

const PageBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const params = useSearchParams()
  const pathname = usePathname()
  const query = params.toString()
  const title = titleFromPath(pathname)
  const address = useMemo(
    () => title !== null ? { by: 'title' as const, title } : readAddress(new URLSearchParams(query)),
    [query, title],
  )

  const [view, setView] = useState<View | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [comments, setComments] = useState<Comment[]>([])
  const [commentsCursor, setCommentsCursor] = useState<string | null>(null)
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set())
  const [hidden, setHidden] = useState<{ loading: boolean; items: HistoryEntry[]; partial: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Moved on after a write here, so the page is read again: the server does not send it back. */
  const [reloads, setReloads] = useState(0)
  /**
   * Whether an upload is out, and what the last one left to say. Here rather
   * than in the files section, because any read of this page takes that
   * section down (#208, #209 review); cleared when another page is opened,
   * whose upload this is not.
   */
  const [filesUpload, setFilesUpload] = useState<PageUpload>(NO_UPLOAD)
  /** What the last file purge here said when it did not finish (#231), kept for the same reason. */
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null)
  /** A file purge is out (#231): the page's own writes wait for it, as the files list does. */
  const [filesPurging, setFilesPurging] = useState(false)
  /**
   * Where the task being ticked is (#276), while its write is out: drawn as
   * asked, and every other box held until it answers.
   */
  const [pendingTask, setPendingTask] = useState<number | null>(null)
  /**
   * Why a tick was not saved, said beside the body rather than at the foot of
   * the page: because the page had changed — kept across the read that
   * follows, which is the point of it — or because the write failed. Cleared
   * when another page is opened or another box pressed.
   */
  const [taskNotice, setTaskNotice] = useState<{ text: string; failed: boolean } | null>(null)
  /**
   * Moved on by every address opened, and only by that: an upload begun here
   * and answered after another page was opened is not that page's (#209
   * review). Not `opened`, which every read of this page moves on too — a
   * comment posted while a file is going up is still the same page.
   */
  const shownAddress = useRef(0)
  useEffect(() => {
    shownAddress.current += 1
    setFilesUpload(NO_UPLOAD)
    setPurgeNotice(null)
    setTaskNotice(null)
    setFilesPurging(false)
    // A write's hold ends with the page it was for, not with a read of the
    // same page — an upload's read can land while a tick is out (#276 review).
    setActing(false)
    setPendingTask(null)
  }, [address])
  const startUpload = uploadStarter(() => shownAddress.current, shownAddress.current, {
    show: setFilesUpload,
    reload: () => setReloads((count) => count + 1),
  })
  /** A write from this screen is in flight: a status, a comment, hiding one. */
  const [acting, setActing] = useState(false)
  /**
   * Which page was just marked useful here (#266), so the screen can say it
   * was: nothing on the page itself shows the mark, and a button that did
   * nothing visible would be pressed again. Kept by id, so the next page
   * opened does not say it of itself.
   */
  const [markedUseful, setMarkedUseful] = useState<string | null>(null)
  const [commentText, setCommentText] = useState('')
  /** Whether the comments are open, kept across the reads a write causes (`isOpenFor`). */
  const [commentsShown, setCommentsShown] = useState<Disclosure>(CLOSED)
  /**
   * Moved on by every keystroke in the comment box. Comparing the text instead
   * would wipe the same words deleted and typed again while a post was out.
   */
  const commentEdits = useRef(0)
  const backlinks = useListing<PageSummary>('backlinks')
  const { reload: reloadBacklinks } = backlinks
  /** Moved on by every address opened; an answer about an earlier one is dropped. */
  const opened = useRef(0)
  /**
   * The comments cursor being read, if one is. A second press with the same
   * cursor would append the same comments twice.
   */
  const commentsInFlight = useRef<string | null>(null)
  /**
   * The revision the body on screen is of, null while a read of the page is
   * out. A saved tick is put on the page only while this is still the revision
   * it was written against (#329, `afterSaved`); a ref, because the answer
   * needs what is shown now, not what was when the box was pressed.
   */
  const shownRevision = useRef<string | null>(null)
  /** Whether comments past the first read have been read with *More*; a background read leaves those alone. */
  const moreCommentsRead = useRef(false)

  useEffect(() => {
    if (!viewer || address.by === 'none') return
    const token = (opened.current += 1)
    const current = () => opened.current === token
    commentsInFlight.current = null
    moreCommentsRead.current = false
    shownRevision.current = null
    setView(null)
    setFailure(null)
    setComments([])
    setCommentsCursor(null)
    setMissing(new Set())
    setHidden(null)
    setError(null)

    const linking = (keyword: string) =>
      void reloadBacklinks(async (cursor) => {
        const data = unwrap(
          'pagesLinking',
          await client.queries.pagesLinking({ keyword, limit: 25, ...(cursor ? { cursor } : {}) }),
        )
        return { items: data.pages as PageSummary[], cursor: data.cursor }
      }, keyword)

    void (async () => {
      const { data, errors } = await client.queries.readPage(pageArguments(address))
      if (!current()) return
      if (errors?.length || !data) {
        const message = errors?.[0]?.message ?? 'readPage answered nothing'
        const refusal = refusalOf(message)
        if (refusal.code !== 'notFound' && refusal.code !== 'gone') console.error('readPage failed', errors)
        setFailure(refusal)
        // What links a page nobody has written is the way into writing it.
        if (refusal.code === 'notFound' && address.by === 'title') linking(normalizeName(address.title))
        if (refusal.code === 'notFound' && address.by === 'issue') linking(issueKeyword(address.issueNumber))
        if (refusal.code === 'gone') {
          // Its history is reached by id: by id it is, and by number the
          // history answers with the id.
          const pageId = address.by === 'id' ? address.pageId : await pageIdOf(address)
          if (current() && pageId) setFailure({ ...refusal, pageId })
        }
        return
      }
      shownRevision.current = data.currentRevisionId
      setView(data)
      setComments(data.activeComments.filter((comment): comment is Comment => Boolean(comment)))
      setCommentsCursor(data.commentsCursor ?? null)
      linking(backlinkKeyword(data))
      const links = new Set(data.keywords.filter((keyword): keyword is string => Boolean(keyword)))
      const unwritten = await wantedAmong(links)
      if (current()) setMissing(unwritten)
    })()
  }, [viewer, address, reloadBacklinks, reloads])

  /**
   * The page looked at again while it is on screen (#329), so that what
   * another person or an agent wrote shows without a reload. Unlike the read
   * above, nothing is taken down for it: the answer is put on the screen as it
   * stands — the comment being typed, what is open and the reader's place all
   * stay — and only when it shows something new (`pageStamp`).
   *
   * Not asked while this screen is writing, and an answer is dropped when
   * anything happened to the page here while it was out: another read began,
   * another address was opened, a tick was saved, or a write started. A page
   * deleted meanwhile, or an address that now names another page, goes through
   * the ordinary read, which is the one that knows how to say so.
   */
  const watchPaused = useRef(true)
  const shownView = useRef<View | null>(null)
  // Kept in refs for the watch, which outlives the render it was started in.
  useEffect(() => {
    watchPaused.current =
      !view || failure !== null || acting || pendingTask !== null || filesPurging || filesUpload.busy
    shownView.current = view
  })
  const article = useRef<HTMLElement>(null)
  /** Where the reader was when a background read changed the body, put back once it is drawn. */
  const anchor = useRef<ScrollAnchor | null>(null)
  useLayoutEffect(() => {
    if (!anchor.current) return
    restoreAnchor(article.current, anchor.current)
    anchor.current = null
  }, [view])

  useEffect(() => {
    if (!viewer || address.by === 'none') return
    return startPageWatch({
      environment: browserWatchEnvironment(),
      paused: () => watchPaused.current,
      check: async () => {
        const read = opened.current
        const place = shownAddress.current
        const revision = shownRevision.current
        if (revision === null) return
        const { data, errors } = await client.queries.readPage(pageArguments(address))
        const before = shownView.current
        if (
          opened.current !== read ||
          shownAddress.current !== place ||
          shownRevision.current !== revision ||
          watchPaused.current ||
          !before
        ) {
          return
        }
        if (errors?.length || !data) {
          const { code } = refusalOf(errors?.[0]?.message ?? '')
          if (code === 'gone' || code === 'notFound') setReloads((count) => count + 1)
          else console.error('checking the page again failed', errors)
          return
        }
        if (data.pageId !== before.pageId) {
          setReloads((count) => count + 1)
          return
        }
        if (pageStamp(data) === pageStamp(before)) return

        if (data.content !== before.content) anchor.current = takeAnchor(article.current)
        shownRevision.current = data.currentRevisionId
        setView(data)
        // The comments read here are the first of them; ones read further with *More* are left as they are.
        if (!moreCommentsRead.current) {
          setComments(data.activeComments.filter((comment): comment is Comment => Boolean(comment)))
          setCommentsCursor(data.commentsCursor ?? null)
        }
        const links = new Set(data.keywords.filter((keyword): keyword is string => Boolean(keyword)))
        const unwritten = await wantedAmong(links)
        if (opened.current === read && shownAddress.current === place) setMissing(unwritten)
      },
    })
  }, [viewer, address])

  // A comment half written about one page is not about the next one opened.
  useEffect(() => setCommentText(''), [address])

  /**
   * One write from this screen, then the page read again. Started for the page
   * on screen: if another is opened meanwhile, the answer is dropped, and the
   * other page is not read again for it. A read of the same page meanwhile —
   * an upload finishing — is not another page: the answer is still this
   * page's, and its hold is released by it (#276 review).
   */
  const act = async (
    what: string,
    run: () => Promise<{ errors?: readonly { message: string }[] | null }>,
  ): Promise<boolean> => {
    const token = shownAddress.current
    const current = () => shownAddress.current === token
    setActing(true)
    setError(null)
    let done = false
    try {
      const { errors } = await run()
      if (!current()) return false
      if (errors?.length) {
        console.error(`${what} failed`, errors)
        setError(errors[0]?.message ?? `${what} failed`)
      } else {
        done = true
      }
    } catch (cause) {
      console.error(`${what} threw`, cause)
      if (current()) setError(cause instanceof Error ? cause.message : `${what} failed`)
    }
    if (!current()) return false
    setActing(false)
    if (done) setReloads((count) => count + 1)
    return done
  }

  const setStatus = (status: 'active' | 'inactive') => {
    if (!view) return
    const { pageId } = view
    void act('setPageStatus', () => client.mutations.setPageStatus({ pageId, status }))
  }

  /** Records that this page helped (#266): it moves up the Recently used list, and nothing else of it changes. */
  const markUseful = async () => {
    if (!view) return
    const { pageId } = view
    setMarkedUseful(null)
    if (await act('markPageUseful', () => client.mutations.markPageUseful({ pageId }))) setMarkedUseful(pageId)
  }

  /**
   * A task's box pressed (#276): the body with that marker flipped, written
   * against the revision on screen. Like `act`, for the page on screen only,
   * and holding the screen's other writes while it is out; unlike it, a
   * refusal because somebody wrote first is not an error to show raw. The page
   * is read again and the notice says nothing was saved; their text stays.
   * Any other failure leaves the page as it is shown, the box as it was.
   *
   * Saved, the body and the revision the server answered with are put on the
   * page where it stands (#329): reading it again took the whole screen down
   * and back for one box. Only the body, its revision and when it changed are
   * set — a tick moves no title, status or keyword — and only while the screen
   * still shows the revision written against (`afterSaved`), so a read of this
   * page answered around the write is neither overwritten by this nor shown in
   * place of it.
   */
  const toggleTask = async ({ offset, checked }: TaskToggle) => {
    if (!view || acting || filesPurging || pendingTask !== null) return
    // The address, not `opened`: a read of this same page while the write is
    // out — an upload finishing — must not drop its answer (#276 review).
    const token = shownAddress.current
    const page = view
    setError(null)
    setTaskNotice(null)
    await runTaskToggle({
      save: () => saveTaskToggle({ page, offset, checked, write: (args) => client.mutations.writePage(args) }),
      stillHere: () => shownAddress.current === token,
      hold: () => {
        setActing(true)
        setPendingTask(offset)
      },
      release: () => {
        setActing(false)
        setPendingTask(null)
      },
      notice: (outcome) => {
        if (outcome.kind === 'failed') setTaskNotice({ text: `${t('page.taskFailed')} ${outcome.message}`, failed: true })
        else if (outcome.kind === 'conflict') setTaskNotice({ text: t('page.taskConflict'), failed: false })
      },
      apply: (saved) => {
        const { content, revisionId, updatedAt } = saved
        const next = afterSaved(shownRevision.current, page.currentRevisionId, revisionId)
        if (next === 'reload' || revisionId === null) return false
        if (next === 'keep') return true
        shownRevision.current = revisionId
        setView((shown) =>
          shown && shown.pageId === page.pageId && shown.currentRevisionId === page.currentRevisionId
            ? {
                ...shown,
                content,
                currentRevisionId: revisionId,
                revisionId,
                parentRevisionId: shown.currentRevisionId,
                updatedAt: updatedAt ?? shown.updatedAt,
                lastEditedByActorId: viewer?.memberId ?? shown.lastEditedByActorId,
              }
            : shown,
        )
        return true
      },
      // Changed meanwhile, gone, or saved while a read was out: what the server now has is read and shown.
      reload: () => setReloads((count) => count + 1),
    })
  }

  /** Hides a comment, or shows a hidden one again: one at a time, by its key. */
  const setCommentShown = (commentSk: string, status: 'active' | 'inactive') => {
    if (!view) return
    const { pageId } = view
    void act('setCommentStatus', () =>
      client.mutations.setCommentStatus({ pageId, commentSks: [commentSk], status }),
    )
  }

  /** A comment, and with it — for an issue — closing or reopening it. */
  const postComment = async (status?: 'active' | 'inactive') => {
    if (!view || commentText.trim() === '') return
    const { pageId } = view
    const body = commentText
    const edits = commentEdits.current
    const posted = await act('commentOnPage', () =>
      client.mutations.commentOnPage({ pageId, body, ...(status ? { status } : {}) }),
    )
    // Only what was sent is cleared: anything typed while it was on its way stays.
    if (posted && commentEdits.current === edits) setCommentText('')
  }

  /** The active comments after those already shown. */
  const moreComments = async () => {
    if (!view || !commentsCursor || commentsInFlight.current === commentsCursor) return
    // Following a link in the body reuses this component for the next page, so
    // an answer that arrives after it is about a page no longer shown.
    const token = opened.current
    const current = () => opened.current === token
    commentsInFlight.current = commentsCursor
    try {
      const { data, errors } = await client.queries.readPage({ pageId: view.pageId, commentsCursor })
      if (!current()) return
      if (errors?.length || !data) {
        console.error('reading more comments failed', errors)
        setError(errors?.[0]?.message ?? 'readPage failed')
        return
      }
      moreCommentsRead.current = true
      setComments((before) => [
        ...before,
        ...data.activeComments.filter((comment): comment is Comment => Boolean(comment)),
      ])
      setCommentsCursor(data.commentsCursor ?? null)
    } finally {
      if (current()) commentsInFlight.current = null
    }
  }

  /**
   * The hidden comments, read when somebody opens them. They are in the history
   * and nowhere else, so the history is read until as many have been found as
   * the page says it has.
   */
  const openHidden = async () => {
    if (!view || hidden) return
    const token = opened.current
    const current = () => opened.current === token
    setHidden({ loading: true, items: [], partial: false })
    const found: HistoryEntry[] = []
    let cursor: string | null = null
    let partial = false
    try {
      for (let read = 0; ; read += 1) {
        if (read === HIDDEN_PAGES) {
          partial = true
          break
        }
        const history: { entries: (HistoryEntry | null | undefined)[]; cursor?: string | null } = unwrap(
          'pageHistory',
          await client.queries.pageHistory({ pageId: view.pageId, limit: 100, ...(cursor ? { cursor } : {}) }),
        )
        // Another page was opened while this one's history was being read.
        if (!current()) return
        for (const entry of history.entries) {
          if (entry?.entry === 'comment' && entry.status === 'inactive') found.push(entry)
        }
        cursor = history.cursor ?? null
        if (!cursor || found.length >= view.hiddenCommentCount) break
      }
    } catch (cause) {
      if (!current()) return
      console.error('reading hidden comments failed', cause)
      partial = true
      setError(cause instanceof Error ? cause.message : 'pageHistory failed')
    }
    setHidden({ loading: false, items: found, partial })
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  if (address.by === 'none') {
    return (
      <Chrome title={t('nav.pages')} wide>
        <p className="error">{address.reason}</p>
        <Link href="/pages">{t('nav.pages')}</Link>
      </Chrome>
    )
  }

  if (failure) {
    const asked = describe(address)
    return (
      <Chrome title={asked} wide>
        {failure.code === 'gone' ? (
          <>
            <p>{t('page.gone')}</p>
            {failure.pageId ? <Link href={historyHref(failure.pageId)}>{t('page.openHistory')}</Link> : null}
          </>
        ) : failure.code === 'notFound' ? (
          <>
            <p>
              {t(
                address.by === 'title'
                  ? 'page.notFoundTitle'
                  : address.by === 'issue'
                    ? 'page.notFoundIssue'
                    : 'page.notFoundId',
              )}
            </p>
            {/* An issue's number is the server's to give, so only a title can be made. */}
            {address.by === 'title' ? (
              <Link href={newPageHref({ type: 'document', title: address.title })}>{t('page.create')}</Link>
            ) : null}
          </>
        ) : (
          <p className="error">{failure.detail}</p>
        )}
        {failure.code === 'notFound' && address.by !== 'id' ? (
          <section>
            <h2>{t('page.backlinks')}</h2>
            <PageRows pages={backlinks.items} />
            <ListFooter listing={backlinks} />
          </section>
        ) : null}
      </Chrome>
    )
  }

  if (!view) {
    return (
      <Chrome title={describe(address)} wide>
        <p className="hint">{t('common.loading')}</p>
      </Chrome>
    )
  }

  // The parents in the title are links above the heading; the heading is its last segment.
  const trail = titleTrail(view.title)
  const heading = view.type === 'issue' && view.issueNumber ? `#${view.issueNumber} ${trail.name}` : trail.name
  const keywords = view.keywords.filter((keyword): keyword is string => Boolean(keyword))
  const commentBytes = utf8ByteLength(commentText)
  const canComment = !acting && commentText.trim() !== '' && commentBytes <= MAX_COMMENT_BYTES

  return (
    <Chrome
      title={heading}
      titleIcon={view.type === 'issue' ? <IssueIcon closed={view.status !== 'active'} /> : undefined}
      titleControl={<BookmarkToggle key={view.pageId} page={view} />}
      reading
      crumbs={
        trail.ancestors.length > 0 ? (
          <nav className="breadcrumbs" aria-label={t('page.breadcrumbs')}>
            <ol>
              {trail.ancestors.map((ancestor, index) => (
                <li key={ancestor.title}>
                  {index > 0 ? <span aria-hidden="true">/</span> : null}
                  <Link href={pageHref({ by: 'title', title: ancestor.title })}>{ancestor.name}</Link>
                </li>
              ))}
            </ol>
          </nav>
        ) : undefined
      }
      actions={
        <>
          <Link href={editHref(view.pageId)} className="button">
            {t('page.edit')}
          </Link>
          <Link href={historyHref(view.pageId)} className="button quiet">
            {t('page.history')}
          </Link>
          <button
            type="button"
            className="quiet"
            disabled={acting}
            onClick={() => setStatus(view.status === 'inactive' ? 'active' : 'inactive')}
          >
            {t(view.status === 'inactive' ? 'page.reopen' : 'page.close')}
          </button>
          {/* Documents only: the Recently used list is of documents, and an issue marked would move in no list. */}
          {view.type === 'document' ? (
            <button type="button" className="quiet" disabled={acting} onClick={() => void markUseful()}>
              {t('page.markUseful')}
            </button>
          ) : null}
        </>
      }
    >
      <div className="row wrap hint meta">
        {view.type === 'issue' ? (
          <span className={`issue-status ${view.status}`}>
            {t(view.status === 'active' ? 'page.issueOpen' : 'page.issueClosed')}
          </span>
        ) : (
          <>
            <span className="badge">{view.type}</span>
            {view.format === 'svg' ? <span className="badge">svg</span> : null}
            <span className={`badge ${view.status}`}>{view.status}</span>
          </>
        )}
        <time>{formatMoment(view.updatedAt, locale)}</time>
        {view.lastEditedByActorId ? <Byline actorId={view.lastEditedByActorId} /> : null}
      </div>
      {view.indexed ? null : <p className="hint">{t('page.notIndexed')}</p>}
      {markedUseful === view.pageId ? (
        <p className="hint" role="status">
          {t('page.markedUseful')}
        </p>
      ) : null}

      {/*
        The body, what it is related to, and the rest (#249). One column on a
        phone, in that order; on a wide window the related pages stand beside
        the body, so following one does not mean scrolling past the comments.
      */}
      <div className="reading-grid">
        {/* Read as a document, not as a box among the controls around it. */}
        <article className="document" ref={article}>
          {taskNotice ? (
            <p className={taskNotice.failed ? 'error' : 'hint'} role={taskNotice.failed ? 'alert' : 'status'}>
              {taskNotice.text}
            </p>
          ) : null}
          {view.format === 'svg' ? (
            // A drawing is drawn as a picture, and never read as Markdown (#339).
            <SvgView source={view.content} />
          ) : (
            // The only body whose boxes can be pressed: the current revision, which this screen knows the id of.
            <Markdown
              text={view.content}
              missing={missing}
              onToggleTask={(task) => void toggleTask(task)}
              pendingTask={pendingTask}
              tasksDisabled={acting || filesPurging}
            />
          )}
        </article>

        <aside className="related" aria-label={t('page.related')}>
          {keywords.length > 0 ? (
            <section>
              <h2>{t('page.linksTo')}</h2>
              <ul className="link-list">
                {keywords.map((keyword) => (
                  <li key={keyword}>
                    <Link href={keywordHref(keyword)} className={missing.has(keyword) ? 'wiki missing' : 'wiki'}>
                      {keyword}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section>
            <h2>{t('page.backlinks')}</h2>
            <PageLinks pages={backlinks.items} />
            <ListFooter listing={backlinks} />
          </section>
        </aside>

        <div className="reading-rest">
          <PageFiles
            pageId={view.pageId}
            files={view.files}
            filesCursor={view.filesCursor}
            upload={filesUpload}
            onUploadStarted={startUpload}
            // Which control is worth showing, not permission: the server checks the role.
            canPurge={viewer.role === 'admin'}
            purgeNotice={purgeNotice}
            onPurged={(failure) => {
              setPurgeNotice(failure)
              setReloads((count) => count + 1)
            }}
            onPurging={setFilesPurging}
          />

          {/*
            Closed until somebody opens it (#249): a page is read for its body,
            and the conversation under it is there when wanted, its size said on
            the summary. Held here and not by the element, which the read after
            a comment, a hide or a restore draws afresh: it stays as it was left
            on this page, and starts closed on the next one.
          */}
          <details
            className="comments"
            open={isOpenFor(commentsShown, view.pageId)}
            onToggle={(event) => {
              // The hidden comments' own `details` is inside this one; its toggle is not this.
              if (event.target !== event.currentTarget) return
              setCommentsShown(toggledFor(view.pageId, (event.currentTarget as HTMLDetailsElement).open))
            }}
          >
            <summary>
              <h2>{t('page.comments')}</h2>
              <span className="count-badge">
                {comments.length}
                {commentsCursor ? '+' : ''}
              </span>
              {/* Closed over words not yet sent, it says so: they are kept, not gone. */}
              {commentText.trim() !== '' && !isOpenFor(commentsShown, view.pageId) ? (
                <span className="hint">{t('page.draftKept')}</span>
              ) : null}
              {view.hiddenCommentCount > 0 ? (
                <span className="hint">
                  {view.hiddenCommentCount} {t('page.hiddenComments')}
                </span>
              ) : null}
            </summary>
            {comments.length === 0 ? <p className="hint">{t('page.noComments')}</p> : null}
            <ul className="notes">
              {comments.map((comment) => (
                <li key={comment.commentSk}>
                  <div className="row wrap hint">
                    <time>{formatMoment(comment.createdAt, locale)}</time>
                    <Byline actorId={comment.createdByActorId} agent={comment.createdByAgent} />
                    {comment.postedWithRevisionId ? (
                      <Link href={historyHref(view.pageId, comment.postedWithRevisionId)}>{t('page.postedChange')}</Link>
                    ) : null}
                    <button
                      type="button"
                      className="link"
                      disabled={acting}
                      onClick={() => setCommentShown(comment.commentSk, 'inactive')}
                    >
                      {t('page.hide')}
                    </button>
                  </div>
                  <Markdown text={comment.body} missing={missing} />
                </li>
              ))}
            </ul>
            {commentsCursor ? (
              <button type="button" onClick={() => void moreComments()}>
                {t('page.moreComments')}
              </button>
            ) : null}
            {view.hiddenCommentCount > 0 ? (
              <details
                className="hidden-comments"
                onToggle={(event) => {
                  if ((event.currentTarget as HTMLDetailsElement).open) void openHidden()
                }}
              >
                <summary>
                  {view.hiddenCommentCount} {t('page.hiddenComments')}
                </summary>
                {hidden?.loading ? <p className="hint">{t('common.loading')}</p> : null}
                <ul className="notes">
                  {(hidden?.items ?? []).map((comment) => (
                    <li key={comment.commentSk ?? comment.at}>
                      <div className="row wrap hint">
                        <time>{formatMoment(comment.at, locale)}</time>
                        <Byline actorId={comment.createdByActorId} agent={comment.createdByAgent} />
                        <span className="badge">{t('history.hidden')}</span>
                        {comment.postedWithRevisionId ? (
                          <Link href={historyHref(view.pageId, comment.postedWithRevisionId)}>
                            {t('page.postedChange')}
                          </Link>
                        ) : null}
                        {comment.commentSk ? (
                          <button
                            type="button"
                            className="link"
                            disabled={acting}
                            onClick={() => setCommentShown(comment.commentSk!, 'active')}
                          >
                            {t('page.restore')}
                          </button>
                        ) : null}
                      </div>
                      <Markdown text={comment.body ?? ''} missing={missing} />
                    </li>
                  ))}
                </ul>
                {hidden?.partial ? (
                  <p className="hint">
                    {t('page.hiddenPartial')} <Link href={historyHref(view.pageId)}>{t('page.history')}</Link>
                  </p>
                ) : null}
              </details>
            ) : null}

            <form
              onSubmit={(event) => {
                event.preventDefault()
                void postComment()
              }}
            >
              <label>
                {t('page.newComment')}
                <textarea
                  rows={4}
                  value={commentText}
                  onChange={(event) => {
                    commentEdits.current += 1
                    setCommentText(event.target.value)
                  }}
                />
              </label>
              <p className="hint">
                <span className={commentBytes > MAX_COMMENT_BYTES ? 'count over' : 'count'}>
                  {commentBytes} / {MAX_COMMENT_BYTES} {t('edit.bytes')}
                </span>
              </p>
              <div className="row wrap">
                <button type="submit" disabled={!canComment}>
                  {t('page.comment')}
                </button>
                {view.type === 'issue' ? (
                  <button
                    type="button"
                    disabled={!canComment}
                    onClick={() => void postComment(view.status === 'inactive' ? 'active' : 'inactive')}
                  >
                    {t(view.status === 'inactive' ? 'page.commentReopen' : 'page.commentClose')}
                  </button>
                ) : null}
              </div>
            </form>
          </details>

          <ReorganisePanel title={view.title} />
        </div>
      </div>

      {error ? <p className="error">{error}</p> : null}
    </Chrome>
  )
}

/** What the reader asked for, as a heading while there is no page to name. */
const describe = (address: PageAddress): string =>
  address.by === 'title' ? address.title : address.by === 'issue' ? `#${address.issueNumber}` : address.pageId

/** A deleted page's id, from its history: what a number or a title no longer gives. */
const pageIdOf = async (address: PageAddress): Promise<string | undefined> => {
  const { data, errors } = await client.queries.pageHistory({ ...pageArguments(address), limit: 1 })
  if (errors?.length) {
    console.error('pageHistory for a deleted page failed', errors)
    return undefined
  }
  return data?.pageId
}

/** Which of `links` are known to have no document, from the `wanted` list. */
const wantedAmong = async (links: ReadonlySet<string>): Promise<ReadonlySet<string>> => {
  const found = new Set<string>()
  // `#12` is an issue, never a document: it is not a red link whatever the list says.
  const sought = [...links].filter((keyword) => !keyword.startsWith('#'))
  if (sought.length === 0) return found
  let cursor: string | null = null
  for (let read = 0; read < WANTED_PAGES; read += 1) {
    const { data, errors }: Awaited<ReturnType<typeof client.queries.listKeywords>> =
      await client.queries.listKeywords({ which: 'wanted', limit: 100, ...(cursor ? { cursor } : {}) })
    if (errors?.length || !data) {
      console.error('listKeywords wanted failed', errors)
      break
    }
    for (const entry of data.keywords) {
      if (entry && !entry.hasDocument && links.has(entry.keyword)) found.add(entry.keyword)
    }
    cursor = data.cursor ?? null
    if (!cursor || found.size === sought.length) break
  }
  return found
}
