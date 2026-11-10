'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/resource'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { diffLines, type LineDiff } from '@/lib/diff'
import { useLocale, useT } from '@/lib/locale'
import { Markdown } from '@/lib/markdown'
import { ListFooter } from '@/lib/page-list'
import { pageHref } from '@/lib/pages'
import { unwrap, useListing } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

type Entry = NonNullable<Schema['PageHistoryEntry']['type']>

/** The body of one version, as `readPage` answered it for that revision. */
type Version = { revisionId: string; content: string; at?: string | null }

type Comparison = { from: Version; to: Version; diff: LineDiff }

const byline = (actorId: string, agent?: string | null) =>
  agent ? `${agent} (${actorId.slice(0, 8)})` : actorId.slice(0, 8)

export default function HistoryScreen() {
  return (
    <Suspense fallback={null}>
      <HistoryBody />
    </Suspense>
  )
}

/**
 * Everything that happened to one page, newest first: its versions, its
 * comments (hidden ones included) and its status changes, as one list.
 *
 * Named by `pageId` only. A title follows the name to whatever page holds it
 * now — and once a document is deleted, none does — so a history reached by
 * title could open another page's, or nothing.
 */
const HistoryBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const params = useSearchParams()
  const pageId = params.get('id') ?? ''
  /** A revision whose change to open with, as a comment posted with it links here. */
  const asked = params.get('revision')

  const history = useListing<Entry>('history')
  const { reload } = history
  const [viewing, setViewing] = useState<Version | null>(null)
  const [from, setFrom] = useState<string | null>(null)
  const [to, setTo] = useState<string | null>(null)
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Bodies already read, by revision: a version does not change, so it is read once. */
  const bodies = useRef(new Map<string, string>())
  /**
   * The page whose history is on screen. The screen is reused when the id in
   * the query changes, so a version or a comparison read for the previous one
   * is dropped rather than shown under the next.
   */
  const shownPage = useRef(pageId)

  useEffect(() => {
    if (!viewer || pageId === '') return
    shownPage.current = pageId
    bodies.current = new Map()
    setBusy(false)
    setError(null)
    setViewing(null)
    setFrom(null)
    setTo(null)
    setComparison(null)
    void reload(async (cursor) => {
      const data = unwrap(
        'pageHistory',
        await client.queries.pageHistory({
          pageId,
          newestFirst: true,
          limit: 50,
          ...(cursor ? { cursor } : {}),
        }),
      )
      return { items: data.entries.filter((entry): entry is Entry => Boolean(entry)), cursor: data.cursor }
    })
    // Opened to show one revision's change. The revision says what it was
    // written over, so this does not wait on the list: a comment's revision
    // may be further down the history than its first page reaches.
    if (asked) void showAsked(asked)
  }, [viewer, pageId, asked, reload])

  /** One revision's change, from the revision itself: its body and the one it was written over. */
  const showAsked = async (revisionId: string) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const data = unwrap('readPage', await client.queries.readPage({ pageId, revisionId }))
      if (!current()) return
      bodies.current.set(revisionId, data.content)
      await showChange(revisionId, data.parentRevisionId ?? null, data.revisionCreatedAt ?? data.updatedAt)
    } catch (cause) {
      console.error('reading the asked revision failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  const body = async (revisionId: string): Promise<string> => {
    const known = bodies.current.get(revisionId)
    if (known !== undefined) return known
    const data = unwrap('readPage', await client.queries.readPage({ pageId, revisionId }))
    bodies.current.set(revisionId, data.content)
    return data.content
  }

  const open = async (revisionId: string, at?: string | null) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const content = await body(revisionId)
      if (current()) setViewing({ revisionId, content, at })
    } catch (cause) {
      console.error('reading a version failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  const compare = async (from: string, to: string) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const [before, after] = await Promise.all([body(from), body(to)])
      if (!current()) return
      setComparison({
        from: { revisionId: from, content: before },
        to: { revisionId: to, content: after },
        diff: diffLines(before, after),
      })
    } catch (cause) {
      console.error('comparing versions failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  /**
   * What one revision changed: compared with the one before it, or the
   * revision itself when there is none — the page's first.
   */
  const showChange = async (revisionId: string, parentRevisionId: string | null, at?: string | null) => {
    if (parentRevisionId) await compare(parentRevisionId, revisionId)
    else await open(revisionId, at)
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  if (pageId === '') {
    return (
      <Chrome title={t('page.history')} wide>
        <p className="error">name the page: ?id=</p>
      </Chrome>
    )
  }

  const entries = history.items
  const revisions = entries.filter((entry) => entry.entry === 'revision')
  // The newest version's title is what the page is called, or was when it went.
  const title = revisions[0]?.title ?? pageId

  return (
    <Chrome title={`${t('page.history')}: ${title}`} wide>
      <div className="row wrap">
        <Link href={pageHref({ by: 'id', pageId })}>{t('history.toPage')}</Link>
      </div>

      <div className="row wrap">
        <button
          type="button"
          disabled={!from || !to || from === to || busy}
          onClick={() => {
            if (from && to) void compare(from, to)
          }}
        >
          {t('history.compare')}
        </button>
        <span className="hint">{t('history.pick')}</span>
      </div>

      {comparison ? (
        <section className="detail">
          <div className="bar">
            <h2>{t('history.compare')}</h2>
            <button type="button" onClick={() => setComparison(null)}>
              {t('common.close')}
            </button>
          </div>
          <DiffView comparison={comparison} />
        </section>
      ) : null}

      {viewing ? (
        <section className="detail">
          <div className="bar">
            <h2>
              {t('history.revision')} {viewing.at ? formatMoment(viewing.at, locale) : viewing.revisionId}
            </h2>
            <button type="button" onClick={() => setViewing(null)}>
              {t('common.close')}
            </button>
          </div>
          <Markdown text={viewing.content} />
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="notes history">
        {entries.map((entry, i) => (
          <li key={`${entry.entry}-${entry.revisionId ?? entry.commentSk ?? ''}-${entry.at}-${i}`}>
            <div className="row wrap hint">
              <span className="badge">
                {t(
                  entry.entry === 'revision'
                    ? 'history.revision'
                    : entry.entry === 'comment'
                      ? 'history.comment'
                      : 'history.event',
                )}
              </span>
              <time>{formatMoment(entry.at, locale)}</time>
              <span>{byline(entry.createdByActorId, entry.createdByAgent)}</span>
            </div>
            {entry.entry === 'revision' && entry.revisionId ? (
              <div className="row wrap">
                <span>
                  {entry.title} <span className="hint">({entry.type}, {entry.contentBytes ?? 0} bytes)</span>
                </span>
                <button type="button" disabled={busy} onClick={() => void open(entry.revisionId!, entry.at)}>
                  {t('history.open')}
                </button>
                <label className="pick">
                  <input
                    type="radio"
                    name="from"
                    checked={from === entry.revisionId}
                    onChange={() => setFrom(entry.revisionId ?? null)}
                  />
                  {t('history.from')}
                </label>
                <label className="pick">
                  <input
                    type="radio"
                    name="to"
                    checked={to === entry.revisionId}
                    onChange={() => setTo(entry.revisionId ?? null)}
                  />
                  {t('history.to')}
                </label>
              </div>
            ) : null}
            {entry.entry === 'comment' ? (
              <>
                {entry.status === 'inactive' ? <span className="badge">{t('history.hidden')}</span> : null}
                <Markdown text={entry.body ?? ''} />
                {entry.postedWithRevisionId ? (
                  <PostedWith
                    revisionId={entry.postedWithRevisionId}
                    revision={revisions.find((revision) => revision.revisionId === entry.postedWithRevisionId)}
                    busy={busy}
                    onOpen={(revisionId, at) => void open(revisionId, at)}
                    onChange={(revisionId) => void showAsked(revisionId)}
                  />
                ) : null}
              </>
            ) : null}
            {entry.entry === 'event' ? (
              <p>
                {entry.fromStatus} → {entry.toStatus}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <ListFooter listing={history} />
    </Chrome>
  )
}

/**
 * The revision a comment was posted with (#131): open it, or see what it
 * changed. The change is read from the revision itself, which says what it was
 * written over, so it is offered whether or not the revision's row has been
 * listed yet — the history is newest first, and the comment can come a page
 * before it.
 */
const PostedWith = ({
  revisionId,
  revision,
  busy,
  onOpen,
  onChange,
}: {
  revisionId: string
  revision: Entry | undefined
  busy: boolean
  onOpen: (revisionId: string, at?: string | null) => void
  onChange: (revisionId: string) => void
}) => {
  const t = useT()
  return (
    <div className="row wrap hint">
      <span>{t('history.postedWith')}</span>
      <button type="button" disabled={busy} onClick={() => onOpen(revisionId, revision?.at)}>
        {t('history.openPosted')}
      </button>
      <button type="button" disabled={busy} onClick={() => onChange(revisionId)}>
        {t('history.showChange')}
      </button>
    </div>
  )
}

/**
 * A comparison: the changed lines when the diff could be worked out, and the
 * two versions side by side when it was over budget (`diff.ts`).
 */
const DiffView = ({ comparison }: { comparison: Comparison }) => {
  const t = useT()
  const { diff } = comparison
  if (diff.kind === 'tooLarge') {
    return (
      <>
        <p className="hint">{t('history.tooLarge')}</p>
        <div className="side-by-side">
          <pre>{comparison.from.content}</pre>
          <pre>{comparison.to.content}</pre>
        </div>
      </>
    )
  }
  if (diff.lines.every((line) => line.op === 'same')) return <p className="hint">{t('history.same')}</p>
  return (
    <pre className="diff">
      {diff.lines.map((line, i) => (
        <span key={i} className={line.op}>
          {line.op === 'added' ? '+ ' : line.op === 'removed' ? '- ' : '  '}
          {line.text}
          {'\n'}
        </span>
      ))}
    </pre>
  )
}
